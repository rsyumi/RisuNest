const MAX_ERROR_CHARS = 2048
// Browsers report a deferred ResizeObserver delivery as an error event without an
// Error object; nothing failed, so it is neither logged nor shown.
const BENIGN_ERROR_MESSAGES = new Set([
    'ResizeObserver loop completed with undelivered notifications.',
    'ResizeObserver loop limit exceeded',
])

/** WebKit reports a failure inside its own media controls like this, without an error object or a place. */
function isOpaque(event: ErrorEvent): boolean {
    return event.error == null && event.message === 'Script error.' && !event.filename && !event.lineno
}

function describeError(error: unknown): string {
    if (typeof error === 'string') return error.slice(0, MAX_ERROR_CHARS)
    if (error instanceof Error) {
        // Keep shipped bundle locations without logging request URLs or arbitrary stack contents.
        const locations = [...(error.stack?.slice(0, 16_384).matchAll(/\/assets\/([A-Za-z0-9_.-]+\.js:\d+:\d+)/g) ?? [])]
            .slice(0, 3).map(match => match[1])
        const at = locations.length ? ` at=${locations.join(',')}` : ''
        return `${error.name.slice(0, 100)}: ${error.message.slice(0, 1500)}${at}`
            .slice(0, MAX_ERROR_CHARS)
    }
    return 'Unhandled non-Error value'
}

export function registerRuntimeErrorHandlers(
    target: Window,
    showError: (error: unknown) => void,
    recordError?: (message: string) => Promise<void>,
): () => void {
    const report = (kind: string, error: unknown) => {
        console.error(error)
        if (!recordError) return
        try {
            void recordError(`${kind}: ${describeError(error)}`.slice(0, MAX_ERROR_CHARS))
                .catch(() => {})
        } catch {
            // Reporting must not create another uncaught error.
        }
    }
    const errorHandler = (event: ErrorEvent) => {
        if (event.error == null && BENIGN_ERROR_MESSAGES.has(event.message)) return
        const error = event.error ?? (event.message || 'Unknown runtime error')
        report('Uncaught error', error)
        if (isOpaque(event)) return
        if (typeof Worker === 'undefined' || !(event.target instanceof Worker)) {
            showError(error)
        }
    }
    const rejectionHandler = (event: PromiseRejectionEvent) => {
        report('Unhandled rejection', event.reason)
        showError(event.reason)
    }
    target.addEventListener('error', errorHandler)
    target.addEventListener('unhandledrejection', rejectionHandler)
    return () => {
        target.removeEventListener('error', errorHandler)
        target.removeEventListener('unhandledrejection', rejectionHandler)
    }
}
