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

let keepRunningInstalled = false

/** Gives the app shell the always-keep-running setting now and on every change, restores included. */
export function installAndroidKeepRunning(): void {
    if (!isTauriAndroid || keepRunningInstalled) return
    keepRunningInstalled = true
    let sent: boolean | undefined
    const send = (enabled: boolean) => {
        if (enabled === sent) return
        sent = enabled
        Promise.resolve()
            .then(() => bridge()?.keepRunning(enabled))
            .catch(() => {
                // The next change sends again.
                if (sent === enabled) sent = undefined
            })
    }
    send(getDeviceSettings().androidKeepRunningInBackground)
    subscribeDeviceSettings((settings) => send(settings.androidKeepRunningInBackground))
}
