import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { language } from 'src/lang'

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), alertError: vi.fn() }))
vi.mock('src/ts/storage/webViewRefresh', () => ({ refreshWebView: mocks.refresh }))
vi.mock('src/ts/alert', () => ({ alertError: mocks.alertError }))

import Preloaded from './WebViewRefreshButton.svelte'

describe('WebView refresh button', () => {
    let svelte: typeof import('svelte')
    let WebViewRefreshButton: typeof Preloaded
    let component: ReturnType<typeof svelte.mount> | undefined

    beforeEach(async () => {
        // A started refresh holds the app-wide refresh lock until the page reloads, so each
        // test loads its own copy, with the Svelte runtime that copy is compiled against.
        vi.resetModules()
        svelte = await import('svelte')
        WebViewRefreshButton = (await import('./WebViewRefreshButton.svelte')).default
    })

    afterEach(async () => {
        if (component) await svelte.unmount(component)
        component = undefined
        document.body.replaceChildren()
        vi.resetAllMocks()
    })

    function render(): HTMLButtonElement {
        component = svelte.mount(WebViewRefreshButton, { target: document.body })
        const buttons = document.querySelectorAll('button')
        expect(buttons).toHaveLength(1)
        expect(buttons[0].textContent?.trim()).toBe(language.risuNest.platform.refreshScreen)
        return buttons[0]
    }

    it('blocks repeated clicks during saving and keeps the button busy until navigation', async () => {
        let complete!: () => void
        mocks.refresh.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve }))
        const button = render()
        button.click()
        button.click()
        await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce())
        await svelte.tick()
        expect(button.disabled).toBe(true)
        expect(button.getAttribute('aria-busy')).toBe('true')
        button.click()
        complete()
        await svelte.tick()
        expect(mocks.refresh).toHaveBeenCalledOnce()
        expect(button.disabled).toBe(true)
        expect(mocks.alertError).not.toHaveBeenCalled()
    })

    it('shows a failure and allows a retry when saving fails', async () => {
        mocks.refresh.mockRejectedValueOnce(new Error('save failed'))
        const button = render()
        button.click()
        await vi.waitFor(() => expect(mocks.alertError).toHaveBeenCalledWith(language.risuNest.platform.refreshFailed))
        await svelte.tick()
        expect(button.disabled).toBe(false)
        button.click()
        await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(2))
    })

    it('explains when ongoing work prevents a refresh', async () => {
        mocks.refresh.mockRejectedValueOnce(new Error('webview-refresh-busy'))
        const button = render()
        button.click()
        await vi.waitFor(() => expect(mocks.alertError).toHaveBeenCalledWith(language.risuNest.platform.refreshBusy))
        await svelte.tick()
        expect(button.disabled).toBe(false)
    })
})
