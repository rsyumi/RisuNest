// @vitest-environment happy-dom

import { afterEach, expect, test, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'

const state = vi.hoisted(() => ({
    character: {
        chaId: 'synthetic',
        backgroundHTML: '<style>.panel { color: red }</style>',
    },
    selection: 'conversation-one',
    notify: null as null | ((identity: string) => void),
    acquire: vi.fn(),
    parse: vi.fn(),
}))
vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    return {
        DBState: { db: { characters: [state.character] } },
        selIdState: { selId: 0 },
        moduleBackgroundEmbedding: writable(''),
        ReloadGUIPointer: writable(0),
        ScriptDisplayRefreshPointer: writable(0),
        ScriptDisplayRebuildPointer: writable(0),
    }
})
vi.mock('src/ts/storage/database.svelte', () => ({
    getCurrentCharacter: () => state.character,
    getCurrentChat: () => ({ id: state.selection }),
}))
vi.mock('src/ts/liveDisplayParserLease', () => ({
    captureLiveDisplayParserInputs: (source: unknown) => ({ source }),
    captureLiveDisplayParserSelection: () => state.selection,
    subscribeLiveDisplayParserSelection: (
        notify: (identity: string) => void,
    ) => {
        state.notify = notify
        return () => {
            state.notify = null
        }
    },
    acquireLiveDisplayParserLease: state.acquire,
}))
vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule({
    risuChatParser: (value: string) => value,
    ParseMarkdown: state.parse,
}))
vi.mock('src/ts/process/files/inlayRenderSource', () => ({
    DeferredInlayMarkerRegistry: class {
        clear() {}
    },
    mountDeferredInlaySources: () => () => {},
}))

import BackgroundDom from './BackgroundDom.svelte'
import { ReloadGUIPointer, ScriptDisplayRebuildPointer, ScriptDisplayRefreshPointer } from 'src/ts/stores.svelte'
import { requestScriptDisplayRefresh } from 'src/ts/process/scriptDisplayRefresh'
import { waitForDisplayRendersIdle } from 'src/ts/process/displayRenderActivity'

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((done, fail) => {
        resolve = done
        reject = fail
    })
    return { promise, resolve, reject }
}

let component: ReturnType<typeof mount> | undefined
afterEach(async () => {
    if (component) await unmount(component)
    component = undefined
    document.body.replaceChildren()
    vi.resetAllMocks()
    ReloadGUIPointer.set(0)
    ScriptDisplayRefreshPointer.set(0)
    ScriptDisplayRebuildPointer.set(0)
    state.selection = 'conversation-one'
    // A background that is gone holds no reader of the screen.
    expect(await waitForDisplayRendersIdle({ timeoutMs: 1_000 })).toBe(true)
})

test('keeps shared CSS through delayed admission, repeated reloads and stale parse completion', async () => {
    const first = '<style>.panel { color: red }</style><div>first</div>'
    const latest = '<style>.panel { color: blue }</style><div>latest</div>'
    state.acquire.mockResolvedValue({ release: vi.fn() })
    state.parse.mockResolvedValue(first)
    const host = document.createElement('div')
    document.body.append(host)
    component = mount(BackgroundDom, { target: host })
    await vi.waitFor(() => expect(host.querySelector('style')).not.toBeNull())
    const oldStyle = host.querySelector('style')
    const admission = deferred<{ release(): void }>()
    const stale = deferred<string>()
    const newest = deferred<string>()
    state.acquire.mockReturnValueOnce(admission.promise)
    state.parse
        .mockReturnValueOnce(stale.promise)
        .mockReturnValueOnce(newest.promise)
    ReloadGUIPointer.update((value) => value + 1)
    await tick()
    expect(host.querySelector('style')).toBe(oldStyle)
    admission.resolve({ release: vi.fn() })
    await vi.waitFor(() => expect(state.parse).toHaveBeenCalledTimes(2))
    expect(host.querySelector('style')).toBe(oldStyle)
    ReloadGUIPointer.update((value) => value + 1)
    await vi.waitFor(() => expect(state.parse).toHaveBeenCalledTimes(3))
    expect(host.querySelector('style')).toBe(oldStyle)
    newest.resolve(latest)
    await vi.waitFor(() => expect(host.textContent).toContain('latest'))
    stale.resolve('<div>stale, missing stylesheet</div>')
    await tick()
    expect(host.querySelector('style')?.textContent).toContain('blue')
    expect(host.textContent).not.toContain('stale')

    for (let i = 0; i < 16; i++) {
        const next = deferred<string>()
        state.parse.mockReturnValueOnce(next.promise)
        const previousStyle = host.querySelector('style')
        ReloadGUIPointer.update((value) => value + 1)
        await vi.waitFor(() => expect(state.parse).toHaveBeenCalledTimes(4 + i))
        expect(host.querySelector('style')).toBe(previousStyle)
        next.resolve(
            `<style>.panel { color: blue }</style><div>revision-${i}</div>`,
        )
        await vi.waitFor(() =>
            expect(host.textContent).toContain(`revision-${i}`),
        )
        expect(host.querySelector('style')).not.toBeNull()
    }

    // Styles from another conversation must not survive navigation.
    state.acquire.mockReturnValueOnce(new Promise(() => {}))
    state.selection = 'conversation-two'
    state.notify?.(state.selection)
    await tick()
    expect(host.querySelector('style')).toBeNull()
})

test('holds a reader of the screen through delayed admission and parse of a refreshed background', async () => {
    state.acquire.mockResolvedValue({ release: vi.fn() })
    state.parse.mockResolvedValue('<div>before</div>')
    const host = document.createElement('div')
    document.body.append(host)
    component = mount(BackgroundDom, { target: host })
    await vi.waitFor(() => expect(host.textContent).toContain('before'))
    expect(await waitForDisplayRendersIdle({ timeoutMs: 1_000 })).toBe(true)

    const admission = deferred<{ release(): void }>()
    const parse = deferred<string>()
    state.acquire.mockReturnValueOnce(admission.promise)
    state.parse.mockReturnValueOnce(parse.promise)
    requestScriptDisplayRefresh({ data: true })
    let idle: boolean | undefined
    const waiting = waitForDisplayRendersIdle({ timeoutMs: 5_000 }).then((value) => { idle = value })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(idle).toBeUndefined()
    admission.resolve({ release: vi.fn() })
    await vi.waitFor(() => expect(state.parse).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(idle).toBeUndefined()
    parse.resolve('<div>after</div>')
    await waiting
    expect(idle).toBe(true)
    expect(host.textContent).toContain('after')
})

test('rebuilds identical markup on an explicit script reload and keeps it on a variable refresh', async () => {
    state.acquire.mockResolvedValue({ release: vi.fn() })
    state.parse.mockResolvedValue('<input type="checkbox">')
    const host = document.createElement('div')
    document.body.append(host)
    component = mount(BackgroundDom, { target: host })
    await vi.waitFor(() => expect(host.querySelector('input')).not.toBeNull())
    const panel = host.querySelector('input')

    ScriptDisplayRebuildPointer.update((value) => value + 1)
    ScriptDisplayRefreshPointer.update((value) => value + 1)
    await vi.waitFor(() => expect(host.querySelector('input')).not.toBe(panel))
    expect(state.parse).toHaveBeenCalledTimes(2)

    const rebuilt = host.querySelector('input')
    ScriptDisplayRefreshPointer.update((value) => value + 1)
    await vi.waitFor(() => expect(state.parse).toHaveBeenCalledTimes(3))
    await new Promise((resolve) => setTimeout(resolve))
    expect(host.querySelector('input')).toBe(rebuilt)
})

test('retains the last stylesheet on a failed refresh and recovers on a script variable refresh', async () => {
    state.acquire.mockResolvedValue({ release: vi.fn() })
    state.parse.mockResolvedValue(
        '<style>.panel { color: red }</style><div>first</div>',
    )
    const host = document.createElement('div')
    document.body.append(host)
    component = mount(BackgroundDom, { target: host })
    await vi.waitFor(() => expect(host.querySelector('style')).not.toBeNull())
    const style = host.querySelector('style')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
        state.parse.mockRejectedValueOnce(new Error('Synthetic parse failure'))
        ReloadGUIPointer.update((value) => value + 1)
        await vi.waitFor(() =>
            expect(host.querySelector('[role="alert"]')).not.toBeNull(),
        )
        expect(host.querySelector('style')).toBe(style)
        state.parse.mockResolvedValue(
            '<style>.panel { color: blue }</style><div>recovered</div>',
        )
        ScriptDisplayRefreshPointer.update((value) => value + 1)
        await vi.waitFor(() => expect(host.textContent).toContain('recovered'))
        expect(host.querySelector('style')?.textContent).toContain('blue')
        expect(host.querySelector('[role="alert"]')).toBeNull()

        // A render that finds stale history prepares again instead of failing.
        error.mockClear()
        const acquired = state.acquire.mock.calls.length
        state.parse
            .mockImplementationOnce(async () => {
                await Promise.resolve()
                state.acquire.mock.lastCall![0].onStale()
                throw new Error('Synthetic stale history')
            })
            .mockResolvedValue(
                '<style>.panel { color: green }</style><div>prepared again</div>',
            )
        ScriptDisplayRefreshPointer.update((value) => value + 1)
        await vi.waitFor(() => expect(host.textContent).toContain('prepared again'))
        expect(state.acquire).toHaveBeenCalledTimes(acquired + 2)
        expect(host.querySelector('[role="alert"]')).toBeNull()
        expect(error).not.toHaveBeenCalled()
    } finally {
        error.mockRestore()
    }
})

test('retries stale initial preparation during refresh while retaining the published background', async () => {
    state.acquire.mockResolvedValue({ release: vi.fn() })
    state.parse.mockResolvedValue('<style>.panel { color: red }</style><div>published</div>')
    const host = document.createElement('div')
    document.body.append(host)
    component = mount(BackgroundDom, { target: host })
    await vi.waitFor(() => expect(host.textContent).toContain('published'))
    const style = host.querySelector('style')
    const admission = deferred<void>()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
        state.acquire.mockImplementationOnce(async ({ onStale }: { onStale(): void }) => {
            await admission.promise
            queueMicrotask(onStale)
            throw new Error('Synthetic stale initial history')
        })
        state.parse.mockResolvedValue('<style>.panel { color: blue }</style><div>prepared again</div>')
        ScriptDisplayRefreshPointer.update((value) => value + 1)
        await vi.waitFor(() => expect(state.acquire).toHaveBeenCalledTimes(2))
        expect(host.querySelector('style')).toBe(style)
        expect(host.textContent).toContain('published')

        admission.resolve()
        await vi.waitFor(() => expect(host.textContent).toContain('prepared again'))
        expect(host.querySelector('style')?.textContent).toContain('blue')
        expect(host.querySelector('[role="alert"]')).toBeNull()
        expect(error).not.toHaveBeenCalled()
    } finally {
        error.mockRestore()
    }
})
