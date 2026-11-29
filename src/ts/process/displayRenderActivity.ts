// Tracks the shown chat rows and the background while a re-render is queued or running, so a
// plugin reading the screen right after a stored change can wait for the new render.
//
// A render counts from the moment it is queued until its view shows it. One stage hands over to
// the next by beginning the next render before ending its own; stages that hand over through a
// Svelte update (a state change whose effect starts the next render) are covered because idle is
// only reported once the count is still zero after the pending microtasks have run.

let active = 0
let unfinishedEnds = 0
const idleListeners = new Set<() => void>()
let idleCheck: ReturnType<typeof setTimeout> | undefined

function scheduleIdleCheck(): void {
    if (idleCheck !== undefined || idleListeners.size === 0) return
    idleCheck = setTimeout(() => {
        idleCheck = undefined
        if (active > 0) return
        for (const listener of [...idleListeners]) listener()
    }, 0)
}

/**
 * Marks one render as pending or running. The returned function ends it and may be called more
 * than once; `unfinished` ends a render that gave up without showing anything new.
 */
export function beginDisplayRender(): (options?: { unfinished?: boolean }) => void {
    active += 1
    let ended = false
    return (options) => {
        if (ended) return
        ended = true
        active -= 1
        if (options?.unfinished) unfinishedEnds += 1
        if (active === 0) scheduleIdleCheck()
    }
}

/**
 * Resolves `true` once no render is pending or running, or `false` when `timeoutMs` ran out first
 * or a render it waited for gave up. Rejects when `signal` aborts.
 */
export function waitForDisplayRendersIdle(options: { timeoutMs: number; signal?: AbortSignal }): Promise<boolean> {
    const { timeoutMs, signal } = options
    if (signal?.aborted) return Promise.reject(signal.reason)
    const unfinishedAtStart = unfinishedEnds
    return new Promise<boolean>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (settle: () => void) => {
            idleListeners.delete(onIdle)
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            settle()
        }
        const onIdle = () => finish(() => resolve(unfinishedEnds === unfinishedAtStart))
        const onAbort = () => finish(() => reject(signal!.reason))
        idleListeners.add(onIdle)
        scheduleIdleCheck()
        timer = setTimeout(() => finish(() => resolve(false)), timeoutMs)
        signal?.addEventListener('abort', onAbort, { once: true })
    })
}

interface RefreshTarget {
    index(): number | string
    markPending(): void
}

const refreshTargets = new Set<RefreshTarget>()

/**
 * Registers a shown view at a message index. A script display refresh that reaches the index calls
 * `markPending` before its own render ends, so the view counts while its host prepares the new render.
 */
export function registerDisplayRefreshTarget(index: () => number | string, markPending: () => void): () => void {
    const target: RefreshTarget = { index, markPending }
    refreshTargets.add(target)
    return () => {
        refreshTargets.delete(target)
    }
}

/** Marks the registered views at these message indexes as having a re-render queued. */
export function markDisplayRefreshTargetsPending(indexes: Iterable<number | string>): void {
    const reached = new Set([...indexes].map(String))
    if (reached.size === 0) return
    for (const target of [...refreshTargets]) {
        if (reached.has(String(target.index()))) target.markPending()
    }
}
