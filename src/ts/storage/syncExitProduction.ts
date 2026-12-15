import { invoke } from '@tauri-apps/api/core'
import { derived, writable } from 'svelte/store'
import type {
    SyncExitCoordinator,
    SyncExitDecision,
    SyncExitDisposition,
    SyncExitState,
} from './syncExitCoordinator'

export const syncExitDialogState = writable<SyncExitState>({ phase: 'idle' })
export const syncExitDialogOpen = derived(syncExitDialogState, ({ phase }) =>
    phase !== 'idle' && phase !== 'complete' && phase !== 'cancelled')

let coordinator: SyncExitCoordinator | undefined
let unsubscribe: (() => void) | undefined

export function configureSyncExitCoordinator(next: SyncExitCoordinator): void {
    unsubscribe?.()
    coordinator = next
    unsubscribe = coordinator.subscribe((state) => syncExitDialogState.set(state))
}

export function decideSyncExit(choice: SyncExitDecision): boolean {
    return coordinator?.decide(choice) ?? false
}

/** Runs the app's exit drain for a platform whose own exit path does not start it. */
export function requestSyncExit(): Promise<SyncExitDisposition> {
    if (!coordinator) return Promise.reject(new Error('Exit coordinator is not ready'))
    return coordinator.requestExit()
}

export interface CloseRequestedEventLike {
    preventDefault(): void
}

export interface CloseDrainWindow {
    onCloseRequested(
        handler: (event: CloseRequestedEventLike) => void | Promise<void>,
    ): Promise<() => void>
    destroy(): Promise<void>
}

export async function registerWindowCloseDrain(
    window: CloseDrainWindow,
    exitCoordinator: SyncExitCoordinator,
    reportError: (error: unknown) => void = (error) =>
        console.error('Window exit drain failed', error),
    acknowledge: () => Promise<unknown> = () => invoke('desktop_close_ack'),
): Promise<() => void> {
    let closing = false
    let pending = false
    return window.onCloseRequested(async (event) => {
        // A request left unanswered lets a repeated close destroy the window natively.
        acknowledge().catch(() => {})
        if (closing) return
        event.preventDefault()
        if (pending) {
            exitCoordinator.requestExitWithoutSync()
            return
        }
        pending = true
        try {
            if (await exitCoordinator.requestExit() !== 'exit') return
            closing = true
            await window.destroy()
        } catch (error) {
            closing = false
            reportError(error)
        } finally {
            if (!closing) pending = false
        }
    })
}
