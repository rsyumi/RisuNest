import { afterEach, describe, expect, it, vi } from 'vitest'

const platform = vi.hoisted(() => ({ android: true }))

vi.mock('./platform', async () => (await import('./platform.testSupport')).platformModule(() => ({
    runtime: 'tauri', os: platform.android ? 'android' : 'windows',
})))

import { androidGenerationNotificationsEnabled, requestAndroidGenerationNotifications } from './androidGenerationKeepAlive'

describe('Android generation notification bridge', () => {
    afterEach(() => {
        platform.android = true
        delete window.RisuGenerationKeepAlive
    })

    it('does not use an injected bridge outside Tauri Android', async () => {
        const requestNotifications = vi.fn(async () => {})
        const notificationsEnabled = vi.fn(() => true)
        window.RisuGenerationKeepAlive = { requestNotifications, notificationsEnabled } as any
        platform.android = false

        await requestAndroidGenerationNotifications()
        expect(await androidGenerationNotificationsEnabled()).toBeNull()

        expect(requestNotifications).not.toHaveBeenCalled()
        expect(notificationsEnabled).not.toHaveBeenCalled()
    })

    it('reads an unavailable or rejecting bridge as unknown', async () => {
        expect(await androidGenerationNotificationsEnabled()).toBeNull()
        window.RisuGenerationKeepAlive = {
            requestNotifications: async () => { throw new Error('bridge unavailable') },
            notificationsEnabled: async () => { throw new Error('bridge unavailable') },
        } as any
        await expect(requestAndroidGenerationNotifications()).resolves.toBeUndefined()
        expect(await androidGenerationNotificationsEnabled()).toBeNull()
    })
})

describe('Android always keep running setting', () => {
    afterEach(() => {
        platform.android = true
        delete window.RisuGenerationKeepAlive
        localStorage.clear()
    })

    async function freshModules() {
        vi.resetModules()
        const settings = await import('./storage/deviceSettings')
        const { createLocalDeviceMarkers } = await import('./storage/deviceMarkers')
        const { installAndroidKeepRunning } = await import('./androidGenerationKeepAlive')
        settings.loadDeviceSettings(createLocalDeviceMarkers(localStorage))
        return { ...settings, installAndroidKeepRunning }
    }

    it('gives the app shell the stored value at startup and each change after it, once per value', async () => {
        const { installAndroidKeepRunning, updateDeviceSettings } = await freshModules()
        const keepRunning = vi.fn(async (_enabled: boolean) => {})
        window.RisuGenerationKeepAlive = { keepRunning } as any

        installAndroidKeepRunning()
        installAndroidKeepRunning()
        await vi.waitFor(() => expect(keepRunning.mock.calls).toEqual([[false]]))

        updateDeviceSettings({ androidKeepRunningInBackground: true })
        await vi.waitFor(() => expect(keepRunning.mock.calls).toEqual([[false], [true]]))
        updateDeviceSettings({ androidKeepAliveDuringGeneration: true })
        updateDeviceSettings({ androidKeepRunningInBackground: false })
        await vi.waitFor(() => expect(keepRunning.mock.calls).toEqual([[false], [true], [false]]))
    })

    it('sends a value the app shell refused again with the next settings change', async () => {
        const { installAndroidKeepRunning, updateDeviceSettings } = await freshModules()
        const keepRunning = vi.fn(async (_enabled: boolean) => {})
        keepRunning.mockRejectedValueOnce(new Error('bridge unavailable'))
        window.RisuGenerationKeepAlive = { keepRunning } as any

        installAndroidKeepRunning()
        await vi.waitFor(() => expect(keepRunning).toHaveBeenCalledOnce())
        // Lets the refusal settle before the next change.
        await new Promise((resolve) => setTimeout(resolve))
        updateDeviceSettings({ androidKeepAliveDuringGeneration: true })
        await vi.waitFor(() => expect(keepRunning.mock.calls).toEqual([[false], [false]]))
    })

    it('sends nothing outside Tauri Android', async () => {
        platform.android = false
        const { installAndroidKeepRunning, updateDeviceSettings } = await freshModules()
        const keepRunning = vi.fn()
        window.RisuGenerationKeepAlive = { keepRunning } as any

        installAndroidKeepRunning()
        updateDeviceSettings({ androidKeepRunningInBackground: true })
        await new Promise((resolve) => setTimeout(resolve))
        expect(keepRunning).not.toHaveBeenCalled()
    })
})
