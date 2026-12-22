import { earlyStrings } from '../../lang/early'
import { uiLanguageFor } from '../../lang/uiLanguages'
import { invoke } from '@tauri-apps/api/core'
import { cleanupNeedsWebViewUpdate, type AppCleanupStatus } from './appCleanup'

/** A damaged record leaves this screen with nothing that can continue or cancel, so the user removes it outside the app. */
function damagedRecordInstruction(copy: typeof earlyStrings.ko, folder: string | undefined): string {
    const agent = navigator.userAgent
    const lead = copy.damaged + ' '
    if (/Android/i.test(agent)) return lead + copy.android
    if (/iPad|iPhone|iPod/.test(agent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
        return lead + copy.ios
    }
    if (!folder) return copy.damaged
    return lead + copy.desktop.replace('{folder}', () => folder)
}

/** The app stylesheet resets buttons to bare text, so the buttons carry the panel buttons' look. */
const STARTUP_BUTTON_CLASS = 'rounded-md border border-darkborderc bg-darkbutton px-4 py-2 text-textcolor hover:bg-selected disabled:cursor-not-allowed disabled:opacity-50'

export interface AppCleanupEntryDependencies {
    /** Runs once the reset page covers the window, which never shows library content. */
    onPanelShown?: () => void
}

/** This entry must remain independent of application storage and plugins. */
export async function appCleanupBeforeBootstrap(dependencies: AppCleanupEntryDependencies = {}): Promise<void> {
    if (!(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) return
    let status: AppCleanupStatus | undefined
    try {
        status = await invoke<AppCleanupStatus>('app_cleanup_status')
        if (status.pending === false) return
    } catch {
        // A failed status check cannot establish that normal startup is safe.
    }
    const copy = earlyStrings[uiLanguageFor(navigator.language)]
    const host = document.createElement('main')
    // The body does not scroll and #app fills it, so the page covers the viewport itself.
    host.style.cssText = 'position:fixed;inset:0;z-index:100;overflow:auto;color:var(--risu-theme-textcolor,inherit);background:var(--risu-theme-bgcolor,transparent)'
    const panel = document.createElement('section')
    panel.style.cssText = 'font:16px system-ui;padding:2rem;max-width:42rem;margin:auto;line-height:1.6'
    const heading = document.createElement('h1')
    heading.className = 'mb-2 text-2xl font-bold'
    heading.textContent = copy.reset
    const message = document.createElement('p')
    message.className = 'mb-4'
    message.setAttribute('role', 'status')
    const action = document.createElement('button')
    action.textContent = copy.retry
    action.className = STARTUP_BUTTON_CLASS
    const cancel = document.createElement('button')
    cancel.textContent = copy.cancel
    cancel.className = STARTUP_BUTTON_CLASS
    const cancellation = document.createElement('p')
    cancellation.className = 'mt-6 mb-2'
    cancellation.textContent = copy.cancellation
    const updateCancellation = () => {
        cancel.hidden = cancellation.hidden = status?.canCancel !== true
        cancel.disabled = false
    }
    updateCancellation()
    const showFailure = (cause: unknown) => {
        const code = cause instanceof Error ? cause.message : cause
        message.textContent = cleanupNeedsWebViewUpdate(cause)
            ? copy.webview
            : code === 'secret-index-corrupt' || code === 'cleanup-journal-corrupt'
            ? status?.canCancel === true
                ? copy.cancelDamaged
                : damagedRecordInstruction(copy, status?.cleanupFolder)
            : code === 'secret-cleanup-unavailable'
            ? copy.credentials
            : code === 'secret-index-unavailable' || code === 'cleanup-journal-unavailable' || code === 'cleanup-files-busy-or-denied'
            ? copy.files
            : code === 'cleanup-data-root-in-use'
            ? copy.profile
            : code === 'cleanup-path-redirected' || code === 'cleanup-path-overlap' || code === 'cleanup-root-overlaps-install'
            ? copy.location
            : copy.failure
        action.disabled = false
        updateCancellation()
    }
    const refreshFailure = async (cause: unknown) => {
        try { status = await invoke<AppCleanupStatus>('app_cleanup_status') }
        catch { status = undefined }
        showFailure(cause)
    }
    const retry = async () => {
        action.disabled = true
        cancel.disabled = true
        message.textContent = copy.deleting
        try {
            if (!status) {
                status = await invoke<AppCleanupStatus>('app_cleanup_status')
            }
            if (!status.pending) {
                location.reload()
                return
            }
            await invoke('app_cleanup_resume')
        } catch (cause) {
            await refreshFailure(cause)
        }
    }
    action.onclick = () => { void retry() }
    cancel.onclick = () => {
        action.disabled = cancel.disabled = true
        void invoke('app_cleanup_cancel').catch(refreshFailure)
    }
    panel.append(heading, message, action, cancellation, cancel)
    host.append(panel)
    document.getElementById('preloading')?.remove()
    document.body.append(host)
    dependencies.onPanelShown?.()
    if (status?.pending && status.error !== null) showFailure(status.error)
    else await retry()
    await new Promise<never>(() => {})
}
