// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { Message } from 'src/ts/storage/database.svelte'
import { bootChatInteractionApp, interactionCharacterId as characterId, interactionConversationId as conversationId } from './chatInteractionApp.testSupport'

let app: Awaited<ReturnType<typeof bootChatInteractionApp>> | undefined
let mounted: Record<string, any> | undefined
let target: HTMLDivElement

beforeEach(() => {
    target = document.createElement('div')
    target.style.height = '800px'
    document.body.append(target)
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})
afterEach(async () => {
    if (mounted && app) await app.svelte.unmount(mounted)
    mounted = undefined
    app?.restore()
    app = undefined
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.replaceChildren()
})

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const rule = (input: string, out: string) => ({ comment: '', in: input, out, type: 'editdisplay', ableFlag: false })
const rules = [
    // Leaves the stored text as it is.
    rule(' TAG$', '@@inject'),
    // Changes it once.
    rule(' RAW$', ' DONE'), rule(' DONE$', '@@inject'),
    // Changes it on every pass.
    rule(' (\\++)$', ' $1+'), rule(' \\++$', '@@inject'),
]

const rowElement = (id: string) => [...target.querySelectorAll<HTMLElement>('.default-chat-screen [data-chat-render-key]')]
    .find(node => node.querySelector(`[data-chat-id="${id}"]`))
const shown = (...ids: number[]) => ids.map(id => rowElement(`id-${id}`)?.querySelector('.chattext')?.textContent?.trim())
async function editRow(id: string, data: string) {
    const find = <T extends HTMLElement>(selector: string) => vi.waitFor(() => {
        const element = rowElement(id)?.querySelector<T>(selector)
        if (!element) throw new Error(`Row ${id} has no ${selector}`)
        return element
    })
    ;(await find('.button-icon-edit')).click()
    const area = await find<HTMLTextAreaElement>('.message-edit-area')
    area.value = data
    area.dispatchEvent(new Event('input', { bubbles: true }))
    await app!.svelte.tick()
    ;(await find('.button-icon-edit')).click()
}

it('comes to rest over the @@inject rules of a display and saves other edits', async () => {
    const last = ['same TAG', 'once RAW', 'more +']
    const messages = Array.from({ length: 10 }, (_, index): Message =>
        ({ role: index % 2 ? 'char' : 'user', data: last[index - 7] ?? `row ${index}`, chatId: `id-${index}` }))
    const { runtime, raw, svelte } = app = await bootChatInteractionApp({ realChat: true, messages, customscript: rules as never, root: { risunestChatEditPopup: false } as never })
    await (await import('src/ts/globalApi.svelte')).saveDb()
    let commits = 0
    const commit = runtime.store.commit.bind(runtime.store)
    runtime.store.commit = async request => { commits++; return commit(request) }
    const { default: Harness } = await import('./ChatInteractionSurfaces.test.svelte')
    mounted = svelte.mount(Harness, { target, props: { surface: 'bookmark' } })
    const texts = async () => (await raw.readConversation(characterId, conversationId))!.value.message.map((row: Message) => row.data)
    /** Waits until nothing displays or saves any more. */
    const rest = async () => {
        const start = Date.now()
        let state = '', since = start
        while (Date.now() - since < 700) {
            if (Date.now() - start > 15_000) throw new Error('The chat never came to rest')
            await wait(50)
            const memory = runtime.getActiveConversationSession?.()?.materializeCompatibilityArray().map(row => row.data)
            const next = JSON.stringify([commits, target.querySelector('.default-chat-screen')?.textContent, memory, await texts()])
            if (next !== state) [state, since] = [next, Date.now()]
        }
    }
    await rest()
    expect(shown(6, 7, 8, 9)).toEqual(['row 6', 'same', 'once', 'more'])
    await editRow('id-2', 'typed')
    await rest()
    expect(await texts()).toEqual([
        'row 0', 'row 1', 'typed', 'row 3', 'row 4', 'row 5', 'row 6', 'same TAG', 'once DONE', 'more +++++++++++',
    ])
    // An edit of the row itself starts the count again.
    await editRow('id-9', 'again +')
    await rest()
    expect((await texts()).at(-1)).toBe('again +++++++++++')
}, 120_000)
