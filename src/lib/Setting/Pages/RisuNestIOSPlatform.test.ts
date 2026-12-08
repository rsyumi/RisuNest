// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, unmount } from 'svelte'

const native = vi.hoisted(() => {
    const state = { status: 0, afterRequest: 0 }
    const defaultViewport = {
        preventFocusZoom: false,
        allowPinchZoom: true,
        experimentalPageZoom: false,
        pageZoomPercent: 100,
    }
    const viewport = { ...defaultViewport }
    return {
        state,
        defaultViewport,
        viewport,
        invoke: vi.fn(async (command: string, args?: { preferences: typeof viewport }) => {
            if (command === 'ios_viewport_preferences') return { ...viewport }
            if (command === 'ios_set_viewport_preferences') {
                Object.assign(viewport, args?.preferences)
                return
            }
            if (command === 'plugin:ios-native|state') {
                return { notifications: state.status === 2, notificationStatus: state.status }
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

import { language } from 'src/lang'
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
        document.body.replaceChildren()
    })

    async function mountPlatform(status: number, afterRequest = status): Promise<HTMLDivElement> {
        Object.assign(native.viewport, native.defaultViewport)
        native.state.status = status
        native.state.afterRequest = afterRequest
        const target = document.createElement('div')
        document.body.append(target)
        mounted = mount(RisuNestIOSPlatform, { target })
        await vi.waitFor(() => expect(target.querySelector('[role="status"]')).not.toBeNull())
        return target
    }

    it('offers native pinch zoom and saves the optional page scale', async () => {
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
        toggle(labels.iosAllowPinchZoom)?.click()
        await vi.waitFor(() => expect(native.viewport).toEqual({
            ...native.defaultViewport, preventFocusZoom: true, allowPinchZoom: false,
        }))

        await vi.waitFor(() => expect(toggle(labels.iosExperimentalPageZoom)?.disabled).toBe(false))
        expect(toggle(labels.iosExperimentalPageZoom)?.checked).toBe(false)
        expect(target.querySelector('input[type="range"]')).toBeNull()
        toggle(labels.iosExperimentalPageZoom)?.click()
        const slider = await vi.waitFor(() => {
            const input = target.querySelector<HTMLInputElement>('input[type="range"]')
            expect(input?.disabled).toBe(false)
            return input!
        })
        expect([slider.min, slider.max, slider.value]).toEqual(['50', '100', '100'])
        slider.value = '50'
        slider.dispatchEvent(new Event('change', { bubbles: true }))
        await vi.waitFor(() => expect(native.viewport).toEqual({
            preventFocusZoom: true, allowPinchZoom: false, experimentalPageZoom: true, pageZoomPercent: 50,
        }))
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
})
