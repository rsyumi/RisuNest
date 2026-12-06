/**
 * Whether the app counts as off screen for work that runs only on screen. Android keeps the page running and visible
 * off screen for the always-keep-running option, so its shell says when only that option keeps it visible; the page
 * then counts as hidden, as it would without the option. Elsewhere this is the document's own visibility.
 */
export const PAGE_HIDDEN_EVENT = 'risunest-page-hidden'

const listeners = new Set<() => void>()
let hiddenByShell = false

export function isPageHidden(): boolean {
    return hiddenByShell || document.visibilityState === 'hidden'
}

/** Whether the Android shell, not the document, says the page is hidden for the always-keep-running option. */
export function isHiddenByShell(): boolean {
    return hiddenByShell
}

if (typeof window !== 'undefined') {
    window.addEventListener(PAGE_HIDDEN_EVENT, (event) => {
        const before = isPageHidden()
        hiddenByShell = (event as CustomEvent<{ hidden?: unknown } | null>).detail?.hidden === true
        if (isPageHidden() !== before) for (const listener of [...listeners]) listener()
    })
}

/** [listener] hears each change of {@link isPageHidden}, and every document visibility change the shell does not mask. */
export function subscribePageVisibility(listener: () => void): () => void {
    const onVisibility = () => { if (!hiddenByShell) listener() }
    listeners.add(listener)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
        listeners.delete(listener)
        document.removeEventListener('visibilitychange', onVisibility)
    }
}
