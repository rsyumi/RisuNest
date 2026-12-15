import { writable, type Readable } from 'svelte/store'
import { isExitSurfaceActive } from '../appLock/input'

/** About how long a device goes without user activity before a received plugin change unloads its plugins. */
export const PLUGIN_RELOAD_IDLE_MS = 10 * 60_000

/**
 * Calls `report` for trusted user input on `target`: pointer presses and moves, wheel, keys and touches.
 * A pointer move counts only when the pointer's screen position changed. The function is self-contained
 * so plugin frames run it as their first script, before plugin code could replace what it reads.
 */
export function listenForUserInput(target: Window, report: () => void): void {
    const apply = Reflect.apply
    const getter = (name: string) => Object.getOwnPropertyDescriptor(MouseEvent.prototype, name)?.get
    const screenX = getter('screenX')
    const screenY = getter('screenY')
    const read = (get: (() => number) | undefined, event: Event, name: string): number => get ? apply(get, event, []) : event[name]
    let x = NaN
    let y = NaN
    const moved = (event: Event) => {
        const nextX = read(screenX, event, 'screenX')
        const nextY = read(screenY, event, 'screenY')
        if (nextX === x && nextY === y) return false
        x = nextX
        y = nextY
        return true
    }
    const listen = (type: string, counts?: (event: Event) => boolean) => target.addEventListener(type, (event: Event) => {
        if (event.isTrusted && (!counts || counts(event))) report()
    }, { capture: true, passive: true })
    listen('pointerdown')
    listen('click', event => (event as MouseEvent).detail === 0)
    listen('pointermove', moved)
    listen('wheel')
    listen('keydown')
    listen('touchstart')
    listen('touchmove')
}

let lastActivityAt = Date.now()
const inputListeners = new Set<(at: number) => void>()

/** Trusted user input in the app or inside a plugin frame. */
export function recordUserInput(at?: number): void {
    // A throttled frame report can arrive after a newer host input or generation completion.
    lastActivityAt = at === undefined ? Date.now() : Math.max(lastActivityAt, at)
    if (isExitSurfaceActive()) return
    for (const listener of [...inputListeners]) listener(at ?? lastActivityAt)
}

export const userActivity = {
    /** The later of the last user input, the end of the last response generation and the start of this session. */
    lastActivityAt: () => lastActivityAt,
    subscribeInput(listener: (at: number) => void): () => void {
        inputListeners.add(listener)
        return () => { inputListeners.delete(listener) }
    },
}
export type UserActivity = typeof userActivity

let tracking = false
/** Starts counting input on this window and the end of each generation. Later calls do nothing. */
export function installUserActivityTracking(generating: Readable<boolean>): void {
    if (tracking) return
    tracking = true
    if (typeof window !== 'undefined') listenForUserInput(window, recordUserInput)
    let busy = false
    generating.subscribe((value) => {
        if (busy && !value) lastActivityAt = Date.now()
        busy = value
    })
}

/** When the first received plugin change still waiting for user input arrived, or null when none waits. */
export const pluginReloadWaiting = writable<number | null>(null)
export const pluginIdleScreen = writable<'waiting' | 'loading' | null>(null)

/** The same promise covers frame creation and the guest scripts registering providers and hooks. */
export let pluginReloadInProgress: Promise<unknown> | undefined
export async function trackPluginReload<T>(task: Promise<T>): Promise<T> {
    pluginReloadInProgress = task
    try { return await task }
    finally { if (pluginReloadInProgress === task) pluginReloadInProgress = undefined }
}
