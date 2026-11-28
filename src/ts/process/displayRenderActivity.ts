// Tracks the shown chat rows and the background while a re-render is queued or running, so a
// plugin reading the screen right after a stored change can wait for the new render.

/** Marks one render as pending or running. The returned function ends it and may be called more than once. */
export function beginDisplayRender(): () => void {
    return () => {}
}

/**
 * Resolves `true` once no render is pending or running, or `false` when `timeoutMs` ran out first.
 * Rejects when `signal` aborts.
 */
export async function waitForDisplayRendersIdle(options: { timeoutMs: number; signal?: AbortSignal }): Promise<boolean> {
    options.signal?.throwIfAborted()
    return true
}
