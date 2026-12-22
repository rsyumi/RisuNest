import { afterEach, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { language, changeLanguage } from 'src/lang'
import type { PlatformShape } from 'src/ts/platform.testSupport'

const boundary = vi.hoisted(() => ({
    platform: { runtime: 'web', os: 'windows' } as { runtime: 'web' | 'tauri', os: 'windows' },
    refresh: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
}))
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule(() => boundary.platform as PlatformShape))
vi.mock('src/ts/storage/webViewRefresh', () => ({ refreshWebView: boundary.refresh }))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ close: boundary.close }) }))

import SidebarAppControls from './SidebarAppControls.svelte'

const text = language.risuNest.appMenu
let component: ReturnType<typeof mount> | undefined

afterEach(async () => {
    if (component) await unmount(component)
    component = undefined
    document.body.replaceChildren()
})

function render(presentation: 'dropdown' | 'column', onActivate = () => {}) {
    if (component) void unmount(component)
    document.body.replaceChildren()
    component = mount(SidebarAppControls, { target: document.body, props: { presentation, onActivate } })
    const buttons = [...document.querySelectorAll('button')]
    return {
        buttons,
        names: buttons.map(button => button.getAttribute('aria-label') ?? button.textContent?.trim()),
    }
}

it('offers refresh but no exit in a browser tab', () => {
    boundary.platform = { runtime: 'web', os: 'windows' }
    expect(render('dropdown').names).toEqual([text.refresh])
    expect(render('column').names).toEqual([text.refresh])
})

it('updates the open menu when the language changes', async () => {
    const { buttons } = render('column')
    try {
        await changeLanguage('ja')
        await tick()
        expect(buttons[0].textContent?.trim()).toBe(language.risuNest.appMenu.refresh)
        expect(buttons[0].textContent?.trim()).not.toBe(text.refresh)
    } finally {
        await changeLanguage('en')
    }
})

it('closes the menu and reaches the app for each item in the desktop app', async () => {
    boundary.platform = { runtime: 'tauri', os: 'windows' }
    expect(render('column').names).toEqual([text.refresh, text.exit])

    const onActivate = vi.fn()
    const { buttons, names } = render('dropdown', onActivate)
    expect(names).toEqual([text.refresh, text.exit])
    expect(buttons.map(button => button.title)).toEqual([text.refresh, text.exit])

    buttons[0].click()
    await tick()
    expect(onActivate).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(boundary.refresh).toHaveBeenCalledOnce())

    buttons[1].click()
    expect(onActivate).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(boundary.close).toHaveBeenCalledOnce())
})
