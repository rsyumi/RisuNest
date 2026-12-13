/** The tabs of the display settings page, by the index the page keeps for each. */
const DISPLAY_SETTINGS_TABS = { theme: 0, sizeAndSpeed: 1, others: 2 } as const

export type DisplaySettingsTab = keyof typeof DISPLAY_SETTINGS_TABS

/**
 * A tab another screen asked the display settings page to open. The page reads it when it mounts, then clears it,
 * so the next plain visit starts on the first tab again.
 */
let request: DisplaySettingsTab | null = null

export function openDisplaySettingsTab(tab: DisplaySettingsTab): void {
    request = tab
}

/** The tab the page starts on instead of `start`. The legacy GUI (-1) shows no tabs and keeps it. */
export function takeDisplaySettingsTab(start: number): number {
    const tab = request
    request = null
    return start === -1 || tab === null ? start : DISPLAY_SETTINGS_TABS[tab]
}
