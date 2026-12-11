import { language } from 'src/lang'
import { isTauri, isTauriAndroid, isTauriIOS, isTauriMacOS } from '../platform'
import { requestSyncExit, syncExitDialogState } from '../storage/syncExitProduction'

const REFRESH_BLOCKED = ['webview-refresh-busy', 'library-file-operation-busy']
/** How long a desktop close or quit request may take to start the exit drain. */
const EXIT_START_LIMIT_MILLIS = 5_000

let refreshing = false
let exiting = false

/** Reloads the screen from saved data. Resolves true once the reload has started. */
export async function refreshScreen(): Promise<boolean> {
    if (refreshing) return false
    refreshing = true
    try {
        const { refreshWebView } = await import('../storage/webViewRefresh')
        await refreshWebView()
        // The lock stays until the new document replaces this one.
        return true
    } catch (error) {
        refreshing = false
        const { alertError } = await import('../alert')
        const blocked = error instanceof Error && REFRESH_BLOCKED.includes(error.message)
        alertError(blocked ? language.risuNest.platform.refreshBusy : language.risuNest.platform.refreshFailed)
        return false
    }
}

/** A browser tab cannot close itself. */
export function appExitAvailable(): boolean {
    return isTauri
}

/** Saves, waits for sync and ends the app, through the platform's own exit path. */
export async function exitApp(): Promise<void> {
    if (exiting || !appExitAvailable()) return
    exiting = true
    let leaving = false
    try {
        if (isTauriAndroid || isTauriIOS) {
            if (await requestSyncExit() !== 'exit') return
            if (isTauriIOS) {
                // The app ignores a second departure, and stays if the user returns during one.
                const { leaveIOSApp } = await import('../iosNative')
                await leaveIOSApp()
                return
            }
            const bridge = window.RisuLifecycleBridge
            if (typeof bridge?.requestExit !== 'function') throw new Error('Android exit bridge is unavailable')
            bridge.requestExit()
            leaving = true
            return
        }
        // A second close while the drain runs means "exit without sync", so the lock
        // holds until that drain ends.
        await exitDrainSettled(async () => {
            if (isTauriMacOS) {
                const { exit } = await import('@tauri-apps/plugin-process')
                await exit(0)
            } else {
                const { getCurrentWindow } = await import('@tauri-apps/api/window')
                await getCurrentWindow().close()
            }
        })
    } catch (error) {
        const { alertError } = await import('../alert')
        alertError(error instanceof Error ? error : String(error))
    } finally {
        if (!leaving) exiting = false
    }
}

function exitDrainSettled(request: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        let started = false
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        let unsubscribe: (() => void) | undefined
        const settle = (error?: unknown) => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearTimeout(timer)
            unsubscribe?.()
            if (error === undefined) resolve()
            else reject(error)
        }
        unsubscribe = syncExitDialogState.subscribe(({ phase }) => {
            if (phase !== 'idle' && phase !== 'complete' && phase !== 'cancelled') started = true
            else if (started) settle()
        })
        if (settled) unsubscribe()
        timer = setTimeout(() => {
            if (!started) settle()
        }, EXIT_START_LIMIT_MILLIS)
        request().catch((error: unknown) => settle(error ?? new Error('Exit request failed')))
    })
}
