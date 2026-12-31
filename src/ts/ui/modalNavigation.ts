import { isAppLockInputBlocked, isExitSurfaceActive } from '../appLock/input'
import { pluginIdleScreen, recordUserInput } from '../plugins/pluginReloadActivity'
import { get } from 'svelte/store'
import type { alertData } from '../alert'
import { alertStore } from '../stores.svelte'
import { isCompositionKey } from '../hotkeyModifier'

const key = 'risunestModal'
const live = new Set<string>()
const liveNodes = new Map<string, { node: HTMLElement, options: NavigationOptions }>()
let cleanupQueued = false
let cleanupInFlight = false
let pendingHistoryTokens: string[] = []
const historyTokens = (): string[] => Array.isArray(history.state?.[key]) ? history.state[key] : []
const pushHistoryToken = (token: string) => history.pushState({ ...history.state, [key]: [...historyTokens(), token] }, '')
function scheduleCleanup() {
    if (cleanupQueued || cleanupInFlight) return
    cleanupQueued = true
    queueMicrotask(() => {
        cleanupQueued = false
        const tokens = historyTokens()
        let count = 0
        for (let index = tokens.length - 1; index >= 0 && !live.has(tokens[index]); index--) count++
        if (!count) return
        cleanupInFlight = true
        window.addEventListener('popstate', () => {
            cleanupInFlight = false
            for (const token of pendingHistoryTokens) if (live.has(token)) pushHistoryToken(token)
            pendingHistoryTokens = []
            scheduleCleanup()
        }, { once: true })
        history.go(-count)
    })
}
const alertVisible = () => !['none', 'toast', 'wait', 'progress'].includes(get(alertStore).type)
function cancelVisibleAlert(): boolean {
    // Escape or Back repeated before the next queued dialog shows stops here instead of closing the layer below.
    if (get(alertStore).dialogPending) return true
    if (!alertVisible()) return false
    const top = [...live].at(-1)
    const options = top && liveNodes.get(top)?.options
    if (options && options.alertType === get(alertStore).type && options.backWithinAlert?.()) return true
    alertStore.set({ type: 'none', msg: '' })
    return true
}

function consumeBackAboveLayer(): boolean {
    if (isExitSurfaceActive() || cancelVisibleAlert()) return true
    if (!get(pluginIdleScreen)) return false
    recordUserInput()
    return true
}

type NavigationOptions = {
    close(): void
    enabled?: boolean
    /** Set when this layer is the alert itself, so Tab stays inside it. */
    alertType?: alertData['type']
    /** Returns true when Back or Escape moved up one page within this alert. */
    backWithinAlert?(): boolean
    /** Leaves Escape to focused content, such as a code editor that closes its own widgets first. */
    leaveEscape?(event: KeyboardEvent): boolean
}
function navigationLayer(node: HTMLElement, initial: NavigationOptions, trapFocus: boolean) {
    let options = initial
    let token: string | null = null
    let opener: HTMLElement | null = null
    let lastFocused: HTMLElement | null = null
    const rememberFocus = (event: FocusEvent) => { if (event.target instanceof HTMLElement) lastFocused = event.target }
    node.addEventListener("focusin", rememberFocus)
    function activate() {
        if (token || options.enabled === false) return
        opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
        token = crypto.randomUUID()
        live.add(token)
        liveNodes.set(token, { node, get options() { return options } })
        // A pending traversal must finish before adding a replacement screen's entry.
        if (cleanupInFlight) pendingHistoryTokens.push(token)
        else pushHistoryToken(token)
        queueMicrotask(() => {
            if (trapFocus && node.isConnected && isTopmost()) node.querySelector<HTMLElement>('button')?.focus()
        })
    }
    const isTopmost = () => token !== null && [...live].at(-1) === token
    const closeOnBack = () => {
        if (isAppLockInputBlocked()) return
        if (cleanupInFlight || !isTopmost() || !token || historyTokens().includes(token)) return
        const remaining = [...live].filter((entry) => entry !== token)
        if (consumeBackAboveLayer()) {
            history.pushState({ ...history.state, [key]: [...remaining, token] }, '')
            if (!isExitSurfaceActive() && lastFocused?.isConnected) lastFocused.focus()
            return
        }
        if (remaining.some((entry) => !historyTokens().includes(entry))) {
            history.pushState({ ...history.state, [key]: remaining }, '')
        }
        options.close()
    }
    const keydown = (event: KeyboardEvent) => {
        if (!isTopmost() || node.closest('[inert]') || isCompositionKey(event)) return
        if (event.key === 'Escape') {
            if (!alertVisible() && options.leaveEscape?.(event)) return
            event.preventDefault()
            event.stopImmediatePropagation()
            if (!cancelVisibleAlert()) options.close()
            else if (lastFocused?.isConnected) lastFocused.focus()
        }
        if (trapFocus && event.key === 'Tab') {
            const alert = get(alertStore).type
            if (alert !== options.alertType && !['none', 'toast', 'wait'].includes(alert)) return
            const items = [...node.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [contenteditable]:not([contenteditable="false"]), [tabindex="0"]')].filter(item => item.getClientRects().length > 0)
            const first = items[0], last = items.at(-1)
            if (first && last && ((!node.contains(document.activeElement)) || (event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last))) {
                event.preventDefault()
                ;(event.shiftKey ? last : first).focus()
            }
        }
    }
    function deactivate() {
        if (!token) return
        live.delete(token)
        liveNodes.delete(token)
        token = null
        scheduleCleanup()
        // Focus the user already moved elsewhere, such as a text field tapped to close a menu, stays there.
        const focused = document.activeElement
        if (opener?.isConnected && (!focused || focused === document.body || node.contains(focused))) opener.focus()
    }
    window.addEventListener('popstate', closeOnBack)
    window.addEventListener('keydown', keydown, true)
    activate()
    return {
        update(value: NavigationOptions) {
            options = value
            if (options.enabled === false) deactivate()
            else activate()
        },
        destroy() {
            node.removeEventListener('focusin', rememberFocus)
            window.removeEventListener('popstate', closeOnBack)
            window.removeEventListener('keydown', keydown, true)
            deactivate()
        },
    }
}

/**
 * Android Back that the WebView cannot take itself. A dialog shown outside every layer is cancelled
 * instead of leaving the app, except RisuNest's own terms, where a refusal only reloads the same dialog.
 * A layer whose entry the WebView skips, because it was added without a tap, closes through the page.
 */
export function handleRootBack(event: Event) {
    if (isAppLockInputBlocked()) { event.preventDefault(); return }
    if (get(alertStore).type === 'tos') return
    if (consumeBackAboveLayer()) event.preventDefault()
    else if (cleanupInFlight) event.preventDefault()
    else if (historyTokens().some(token => live.has(token))) {
        event.preventDefault()
        history.back()
    }
}

/** Whether keyboard input belongs to `element`: no dialog or app lock takes it, and the topmost layer, if any, holds `element` or lies within it. */
export function receivesInput(element: Node): boolean {
    if (alertVisible() || isAppLockInputBlocked() || isExitSurfaceActive() || get(pluginIdleScreen)) return false
    const top = [...live].at(-1)
    const node = top === undefined ? undefined : liveNodes.get(top)?.node
    return !node || node.contains(element) || element.contains(node)
}

/** Menus participate in Back and Escape without trapping keyboard focus. */
export function backNavigationLayer(node: HTMLElement, options: NavigationOptions) {
    return navigationLayer(node, options, false)
}

/** Let browser/WebView Back dismiss a local dialog and restore its opener. */
export function modalNavigation(node: HTMLElement, options: NavigationOptions) {
    return navigationLayer(node, options, true)
}
