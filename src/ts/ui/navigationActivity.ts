import { get, writable } from 'svelte/store'

export type NavigationActivity = {
    token: number
    kind: 'character' | 'conversation'
}

export const navigationActivity = writable<NavigationActivity | null>(null)

let nextToken = 0
let closing: Promise<boolean> | null = null

export function beginNavigationActivity(kind: NavigationActivity['kind']): {
    isCurrent(): boolean
    finish(): void
} {
    const token = ++nextToken
    closing = null
    navigationActivity.set({ token, kind })

    return {
        isCurrent: () => get(navigationActivity)?.token === token,
        finish: () =>
            navigationActivity.update((value) =>
                value?.token === token ? null : value,
            ),
    }
}

/** Resolves once no opening is under way. */
export async function navigationSettled(): Promise<void> {
    while (get(navigationActivity)) {
        await new Promise<void>((resolve) => {
            const stop = navigationActivity.subscribe((activity) => {
                if (activity) return
                stop()
                resolve()
            })
        })
    }
}

/** Marks the open character as being closed, which shows no activity, until `close` settles. */
export async function trackClosing(close: Promise<boolean>): Promise<boolean> {
    closing = close
    try {
        return await close
    } finally {
        if (closing === close) closing = null
    }
}

/**
 * A press on the character or chat that is still open takes back the opening or closing that would
 * leave it. A chat opening in the open character goes on when that character is pressed. Does nothing
 * when nothing is under way.
 */
export function takeBackNavigation(pressed: NavigationActivity['kind'], fence: () => void): void {
    const activity = get(navigationActivity)
    const leaving = activity !== null && (pressed === 'conversation' || activity.kind === 'character')
    if (!leaving && !closing) return
    fence()
    beginNavigationActivity(pressed).finish()
}
