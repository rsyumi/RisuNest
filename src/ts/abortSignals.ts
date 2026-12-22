/**
 * `AbortSignal.any` for Android System WebView 113 and iOS before 17.4, which lack it.
 * Dispose once the work settles so long-lived inputs keep no listener.
 */
export function joinAbortSignals(signals: readonly (AbortSignal | null | undefined)[]): { signal: AbortSignal; dispose(): void } {
    const controller = new AbortController()
    const listeners = new Map<AbortSignal, () => void>()
    const dispose = () => {
        for (const [signal, listener] of listeners) signal.removeEventListener('abort', listener)
        listeners.clear()
    }
    for (const signal of signals) {
        if (!signal || listeners.has(signal)) continue
        if (signal.aborted) {
            dispose()
            controller.abort(signal.reason)
            break
        }
        const abort = () => {
            dispose()
            controller.abort(signal.reason)
        }
        listeners.set(signal, abort)
        signal.addEventListener('abort', abort, { once: true })
    }
    return { signal: controller.signal, dispose }
}

/** The signal's reason, or an `AbortError` when it was aborted without one. */
export function abortReason(signal: AbortSignal): unknown {
    return signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

/** Settles with `promise`, or rejects with the abort reason as soon as `signal` aborts. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        promise.catch(() => {})
        return Promise.reject(abortReason(signal))
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(abortReason(signal))
        signal.addEventListener('abort', onAbort, { once: true })
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
}
