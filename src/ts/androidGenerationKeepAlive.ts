import './androidNativeControl'
import { isTauriAndroid } from './platform'
import { getDeviceSettings, subscribeDeviceSettings } from './storage/deviceSettings'

export interface AndroidGenerationKeepAliveBridge {
    notificationsEnabled(): boolean | Promise<boolean>
    requestNotifications(): void | Promise<void>
    openNotificationSettings(): boolean | void | Promise<boolean | void>
    webViewVersion(): string | Promise<string>
    keepRunning(enabled: boolean): void | Promise<void>
}

declare global {
    interface Window {
        RisuGenerationKeepAlive?: AndroidGenerationKeepAliveBridge
    }
}

function bridge(): AndroidGenerationKeepAliveBridge | undefined {
    return typeof window === 'undefined' ? undefined : window.RisuGenerationKeepAlive
}

export async function requestAndroidGenerationNotifications(): Promise<void> {
    if (!isTauriAndroid) return
    try {
        await bridge()?.requestNotifications()
    } catch {
        // Permission readiness is read separately; a failed request never implies a grant.
    }
}

export async function androidGenerationNotificationsEnabled(): Promise<boolean | null> {
    if (!isTauriAndroid) return null
    try {
        const value = await bridge()?.notificationsEnabled()
        return typeof value === 'boolean' ? value : null
    } catch {
        return null
    }
}

const KEEP_RUNNING_RETRY_FIRST_MS = 1_000
const KEEP_RUNNING_RETRY_MAX_MS = 30_000
let keepRunningInstalled = false

/**
 * Gives the app shell the always-keep-running setting now and on every change, restores included. One request is in
 * flight at a time and always carries the stored value; a refused one, such as while the bridge is busy, is sent again
 * after a growing wait until the shell holds the stored value.
 */
export function installAndroidKeepRunning(): void {
    if (!isTauriAndroid || keepRunningInstalled) return
    keepRunningInstalled = true
    let applied: boolean | undefined
    let sending = false
    let retryDelay = 0
    let retry: ReturnType<typeof setTimeout> | undefined
    const send = () => {
        if (sending || retry !== undefined) return
        const enabled = getDeviceSettings().androidKeepRunningInBackground
        if (enabled === applied) return
        sending = true
        Promise.resolve()
            .then(() => bridge()?.keepRunning(enabled))
            .then(() => {
                applied = enabled
                retryDelay = 0
            }, () => {
                // A request that timed out may still have reached the shell, so the next one goes either way.
                applied = undefined
                retryDelay = Math.min(retryDelay * 2 || KEEP_RUNNING_RETRY_FIRST_MS, KEEP_RUNNING_RETRY_MAX_MS)
                retry = setTimeout(() => {
                    retry = undefined
                    send()
                }, retryDelay)
            })
            .finally(() => {
                sending = false
                send()
            })
    }
    send()
    subscribeDeviceSettings(() => {
        // A change goes at once instead of waiting out a retry.
        clearTimeout(retry)
        retry = undefined
        send()
    })
}
