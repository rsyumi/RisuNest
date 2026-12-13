// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, unmount } from 'svelte'

const native = vi.hoisted(() => {
    const state = { status: 0, afterRequest: 0, liveAvailable: false, liveEnabled: true }
    return {
        state,
        invoke: vi.fn(async (command: string) => {
            if (command === 'plugin:ios-native|state') {
                return {
                    notifications: state.status === 2, notificationStatus: state.status,
                    liveActivitiesAvailable: state.liveAvailable, liveActivitiesEnabled: state.liveEnabled,
                }
            }
            if (command === 'plugin:ios-native|request_notifications') {
                state.status = state.afterRequest
                return { granted: state.status === 2 }
            }
            if (command === 'plugin:ios-native|open_settings') return { opened: true }
            throw new Error(`Unexpected command ${command}`)
        }),
    }
})

vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('src/ts/alert', () => ({ alertError: vi.fn() }) satisfies Partial<typeof import('src/ts/alert')>)
vi.mock('src/ts/platform', async () =>
    (await import('src/ts/platform.testSupport')).platformModule({ runtime: 'tauri', os: 'ios' }))

import { tick } from 'svelte'
import { language } from 'src/lang'
import { getDeviceSettings, reloadDeviceSettings, updateDeviceSettings } from 'src/ts/storage/deviceSettings'
import { alertError } from 'src/ts/alert'
import RisuNestIOSPlatform from './RisuNestIOSPlatform.svelte'

const commands = () => native.invoke.mock.calls.map(([command]) => command)
const notificationButton = (target: HTMLElement) =>
    [...target.querySelectorAll('button')].find(button =>
        [language.risuNest.platform.allowNotifications, language.risuNest.platform.openSettings]
            .includes(button.textContent?.trim() ?? ''))!

describe('RisuNest iOS platform settings', () => {
    let mounted: ReturnType<typeof mount> | null = null

    afterEach(async () => {
        if (mounted) await unmount(mounted)
        mounted = null
        native.invoke.mockClear()
        vi.restoreAllMocks()
        localStorage.clear()
        reloadDeviceSettings()
        native.state.liveAvailable = false
        native.state.liveEnabled = true
        document.body.replaceChildren()
    })

    async function mountPlatform(status: number, afterRequest = status): Promise<HTMLDivElement> {
        native.state.status = status
        native.state.afterRequest = afterRequest
        const target = document.createElement('div')
        document.body.append(target)
        mounted = mount(RisuNestIOSPlatform, { target })
        await vi.waitFor(() => expect(target.querySelector('[role="status"]')).not.toBeNull())
        return target
    }

    it('persists each zoom choice and keeps the pinch choice while the switch is hidden', async () => {
        const target = await mountPlatform(2)
        const toggle = (label: string) =>
            [...target.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
                .find(input => input.closest('label')?.textContent?.trim() === label)
        const labels = language.risuNest.platform
        await vi.waitFor(() => expect(toggle(labels.iosPreventFocusZoom)?.checked).toBe(false))
        expect(toggle(labels.iosAllowPinchZoom)).toBeUndefined()
        toggle(labels.iosPreventFocusZoom)?.click()
        await vi.waitFor(() => expect(toggle(labels.iosAllowPinchZoom)?.checked).toBe(true))
        await vi.waitFor(() => expect(toggle(labels.iosAllowPinchZoom)?.disabled).toBe(false))
        expect(reloadDeviceSettings()).toMatchObject({ iosPreventFocusZoom: true, iosAllowPinchZoom: true })
        toggle(labels.iosAllowPinchZoom)?.click()
        await vi.waitFor(() => expect(getDeviceSettings().iosAllowPinchZoom).toBe(false))
        toggle(labels.iosPreventFocusZoom)?.click()
        await vi.waitFor(() => expect(getDeviceSettings().iosPreventFocusZoom).toBe(false))
        expect(toggle(labels.iosAllowPinchZoom)).toBeUndefined()
        expect(reloadDeviceSettings()).toMatchObject({ iosPreventFocusZoom: false, iosAllowPinchZoom: false })
        toggle(labels.iosPreventFocusZoom)?.click()
        await vi.waitFor(() => expect(toggle(labels.iosAllowPinchZoom)?.checked).toBe(false))
    })

    it('rolls back a failed device write and lets the user retry', async () => {
        const target = await mountPlatform(2)
        const focus = [...target.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
            .find(input => input.closest('label')?.textContent?.trim() === language.risuNest.platform.iosPreventFocusZoom)!
        vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('storage full') })
        focus.click()
        await vi.waitFor(() => expect(alertError).toHaveBeenCalledWith('Error: storage full'))
        expect(focus.checked).toBe(false)
        expect(getDeviceSettings().iosPreventFocusZoom).toBe(false)
        focus.click()
        await vi.waitFor(() => expect(getDeviceSettings().iosPreventFocusZoom).toBe(true))
        expect(reloadDeviceSettings().iosPreventFocusZoom).toBe(true)
    })

    it('asks iOS for permission before any request, then offers Settings once iOS has an answer', async () => {
        const target = await mountPlatform(0, 1)
        expect(target.querySelector('[role="status"]')?.textContent).toBe(language.risuNest.platform.notificationsOff)
        expect(notificationButton(target).textContent?.trim()).toBe(language.risuNest.platform.allowNotifications)

        notificationButton(target).click()
        await vi.waitFor(() =>
            expect(notificationButton(target).textContent?.trim()).toBe(language.risuNest.platform.openSettings))
        expect(commands()).toContain('plugin:ios-native|request_notifications')
        expect(commands()).not.toContain('plugin:ios-native|open_settings')
    })

    it('shows a granted request as allowed', async () => {
        const target = await mountPlatform(0, 2)
        notificationButton(target).click()
        await vi.waitFor(() =>
            expect(target.querySelector('[role="status"]')?.textContent).toBe(language.risuNest.platform.notificationsOn))
        expect(notificationButton(target).textContent?.trim()).toBe(language.risuNest.platform.openSettings)
    })

    it('opens Settings without asking again after the user has declined', async () => {
        const target = await mountPlatform(1)
        expect(notificationButton(target).textContent?.trim()).toBe(language.risuNest.platform.openSettings)

        notificationButton(target).click()
        await vi.waitFor(() => expect(commands()).toContain('plugin:ios-native|open_settings'))
        expect(commands()).not.toContain('plugin:ios-native|request_notifications')
    })

    it('stores the keep-alive switches, task one on and always one off at first, and follows changes made elsewhere', async () => {
        updateDeviceSettings({ iosKeepAliveDuringTasks: true, iosKeepRunningInBackground: false })
        const target = await mountPlatform(2)
        const toggle = (label: string) => [...target.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
            .find(input => input.closest('label')?.textContent?.trim() === label)!
        const tasks = toggle(language.risuNest.platform.iosKeepAlive)
        const always = toggle(language.risuNest.platform.keepRunning)
        expect(target.textContent).toContain(language.risuNest.platform.iosKeepRunningHelp)
        expect(tasks.checked).toBe(true)
        expect(always.checked).toBe(false)

        tasks.click()
        always.click()
        await tick()
        expect(getDeviceSettings()).toMatchObject({ iosKeepAliveDuringTasks: false, iosKeepRunningInBackground: true })

        // A restore or another screen changing the setting shows here.
        updateDeviceSettings({ iosKeepAliveDuringTasks: true, iosKeepRunningInBackground: false })
        await tick()
        expect(tasks.checked).toBe(true)
        expect(always.checked).toBe(false)
    })

    it('offers the Live Activity switch only when the installed app can show one and the app keeps itself running', async () => {
        updateDeviceSettings({ iosKeepAliveDuringTasks: true, iosKeepRunningInBackground: false, iosLiveActivity: true })
        const labels = (target: HTMLElement) => [...target.querySelectorAll('label')].map(label => label.textContent?.trim())
        // Installed without the extension: nothing to switch.
        let target = await mountPlatform(2)
        expect(labels(target)).not.toContain(language.risuNest.platform.liveActivity)
        await unmount(mounted!)
        mounted = null

        native.state.liveAvailable = true
        target = await mountPlatform(2)
        await vi.waitFor(() => expect(labels(target)).toContain(language.risuNest.platform.liveActivity))
        const live = [...target.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
            .find(input => input.closest('label')?.textContent?.trim() === language.risuNest.platform.liveActivity)!
        expect(live.checked).toBe(true)
        expect(target.textContent).toContain(language.risuNest.platform.liveActivityHelp)
        expect(target.querySelector('[data-live-activity-off]')).toBeNull()

        live.click()
        await tick()
        expect(getDeviceSettings().iosLiveActivity).toBe(false)

        // Neither keep-alive setting on: the app never shows one.
        updateDeviceSettings({ iosKeepAliveDuringTasks: false })
        await tick()
        expect(labels(target)).not.toContain(language.risuNest.platform.liveActivity)
        updateDeviceSettings({ iosKeepRunningInBackground: true, iosLiveActivity: true })
        await tick()
        expect(labels(target)).toContain(language.risuNest.platform.liveActivity)
    })

    it('shows when iOS has Live Activities off for the app and opens Settings', async () => {
        updateDeviceSettings({ iosKeepAliveDuringTasks: true, iosLiveActivity: true })
        native.state.liveAvailable = true
        native.state.liveEnabled = false
        const target = await mountPlatform(2)
        const off = await vi.waitFor(() => {
            const element = target.querySelector<HTMLElement>('[data-live-activity-off]')
            expect(element).not.toBeNull()
            return element!
        })
        expect(off.textContent).toContain(language.risuNest.platform.notificationsOff)
        const open = [...off.querySelectorAll('button')]
            .find(button => button.textContent?.trim() === language.risuNest.platform.openLiveActivitySettings)!
        open.click()
        await vi.waitFor(() => expect(commands()).toContain('plugin:ios-native|open_settings'))

        // Off in the app as well: iOS's switch no longer matters here.
        updateDeviceSettings({ iosLiveActivity: false })
        await tick()
        expect(target.querySelector('[data-live-activity-off]')).toBeNull()
    })
})
