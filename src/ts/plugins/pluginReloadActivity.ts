import { writable, type Readable } from 'svelte/store'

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
    listen('pointermove', moved)
    listen('wheel')
    listen('keydown')
    listen('touchstart')
    listen('touchmove')
}

let lastActivityAt = Date.now()
const inputListeners = new Set<() => void>()

/** Trusted user input in the app or inside a plugin frame. */
export function recordUserInput(): void {
    lastActivityAt = Date.now()
    for (const listener of [...inputListeners]) listener()
}

export const userActivity = {
    /** The later of the last user input, the end of the last response generation and the start of this session. */
    lastActivityAt: () => lastActivityAt,
    subscribeInput(listener: () => void): () => void {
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

interface PluginReloadGenerationGate {
    holds(): boolean
    wait(): Promise<void>
}
let generationGate: PluginReloadGenerationGate = { holds: () => false, wait: async () => {} }
export function setPluginReloadGenerationGate(gate: PluginReloadGenerationGate): void {
    generationGate = gate
}

/** True while a plugin reload that the user's input started must finish before a generation starts. */
export function pluginReloadHoldsGeneration(): boolean {
    return generationGate.holds()
}

/**
 * Waits until that reload has loaded and its plugins have started, so a generation uses their providers and hooks.
 * Resolves whether `selection` still returns what it returned before the wait.
 */
export async function waitForPluginReloadBeforeGeneration(selection: () => string): Promise<boolean> {
    const before = selection()
    await generationGate.wait().catch((error) => console.error(error))
    return selection() === before
}
