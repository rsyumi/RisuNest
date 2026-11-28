import { ReloadChatPointer, ScriptDisplayRebuildPointer, ScriptDisplayRefreshPointer } from '../stores.svelte'
import { beginDisplayRender, markDisplayRefreshTargetsPending } from './displayRenderActivity'
import { displayRowsToRefresh, markDisplayRowsForRebuild, mountedDisplayRows, type ScriptDisplayRefreshRequest } from './scriptVariableReads'

let pending: { all: boolean, data: boolean, keys: Set<string>, endRender: () => void } | null = null
let deferRequest: ((request: ScriptDisplayRefreshRequest) => void) | undefined
let deferRow: ((index: number | string) => void) | undefined

export function createScriptDisplayRefreshBatch() {
    let all = false
    let data = false
    const keys = new Set<string>()
    const indexes = new Map<string, number | string>()
    // Counts from the first held request until the flush has queued the refresh.
    let endRender: (() => void) | null = null
    const hold = () => { endRender ??= beginDisplayRender() }
    return {
        run<T>(callback: () => T): T {
            const previous = deferRequest
            const previousRow = deferRow
            deferRow = index => { hold(); indexes.set(String(index), index) }
            deferRequest = request => {
                hold()
                if ('all' in request) all = true
                else if ('data' in request) data = true
                else for (const key of request.keys) keys.add(key)
            }
            try { return callback() }
            finally { deferRequest = previous; deferRow = previousRow }
        },
        flush(): void {
            const end = endRender
            endRender = null
            try {
                if (all) requestScriptDisplayRefresh({ all: true })
                else if (data) requestScriptDisplayRefresh({ data: true })
                else if (keys.size) requestScriptDisplayRefresh({ keys: [...keys] })
                for (const index of indexes.values()) markDisplayRowsForRebuild(index)
                bumpReloadPointers([...indexes.values()])
            } finally {
                all = false
                data = false
                keys.clear()
                indexes.clear()
                end?.()
            }
        },
    }
}

/**
 * Re-renders the chat rows that read the chat variables a script changed. An explicit
 * `reloadDisplay` re-renders every mounted row and the background, rebuilding their DOM.
 * A `data` change of settings, presets or the character re-renders every mounted row and the
 * background in place. Requests in one task coalesce.
 */
export function requestScriptDisplayRefresh(request: ScriptDisplayRefreshRequest): void {
    if (deferRequest) { deferRequest(request); return }
    if ('keys' in request && request.keys.length === 0) return
    if (!pending) {
        // Counts until the flush has marked the views it reaches.
        pending = { all: false, data: false, keys: new Set(), endRender: beginDisplayRender() }
        queueMicrotask(flushScriptDisplayRefresh)
    }
    if ('all' in request) pending.all = true
    else if ('data' in request) pending.data = true
    else for (const key of request.keys) pending.keys.add(key)
}

/**
 * Re-renders the mounted rows at a message index now and rebuilds their DOM, for a script reload
 * of that message. Scripts may pass the index as a string, which is used as the reload pointer key.
 */
export function rebuildScriptDisplayRow(index: number | string): void {
    if (deferRow) { deferRow(index); return }
    markDisplayRowsForRebuild(index)
    bumpReloadPointers([index])
}

function flushScriptDisplayRefresh(): void {
    const request = pending
    pending = null
    if (!request) return
    try {
        const indexes = request.all ? markDisplayRowsForRebuild()
            : request.data ? mountedDisplayRows() : displayRowsToRefresh({ keys: [...request.keys] })
        if (request.all) ScriptDisplayRebuildPointer.update((value) => value + 1)
        // Clears cached regex results and refreshes the background before rows render again.
        ScriptDisplayRefreshPointer.update((value) => value + 1)
        bumpReloadPointers(indexes)
    } finally {
        request.endRender()
    }
}

function bumpReloadPointers(indexes: Array<number | string>): void {
    if (indexes.length === 0) return
    markDisplayRefreshTargetsPending(indexes)
    ReloadChatPointer.update((pointers) => {
        for (const index of indexes) pointers[index] = (pointers[index] ?? 0) + 1
        return pointers
    })
}
