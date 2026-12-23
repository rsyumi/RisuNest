// @vitest-environment happy-dom

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'
import { writable } from 'svelte/store'

const mocks = vi.hoisted(() => ({ requestChatData: vi.fn(), translate: vi.fn() }))
vi.mock('src/ts/platform', () => ({ isTauri: true }))
vi.mock('src/ts/process/request/request', () => ({ requestChatData: mocks.requestChatData }))
vi.mock('src/ts/process/index.svelte', () => ({ doingChat: writable(false) }))
vi.mock('src/ts/translator/translator', () => ({ translate: mocks.translate }))
vi.mock('src/ts/alert', () => ({ alertConfirm: vi.fn(), alertError: vi.fn() }))
vi.mock('../../ts/util', () => ({ getUserName: () => 'User', replacePlaceholders: (text: string) => text }))
vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    const DBState = $state({ db: {} as Record<string, any> })
    return { DBState, selectedCharID: writable(0) }
})
vi.mock('src/lib/UI/DeferredMarkdown.svelte', async () => ({ default: (await import('./SuggestionLabel.test.svelte')).default }))

import { language } from 'src/lang'
import { beginGenerationEndRun, noteGenerationStarted } from 'src/ts/process/generationEnd'
import { DBState, selectedCharID } from 'src/ts/stores.svelte'
import { deferred } from 'src/ts/storage/saveCoordinator.testSupport'
import Suggestion from './Suggestion.svelte'

let mounted: ReturnType<typeof mount>
const writeSuggestions = vi.fn(async (_suggestions: readonly string[]) => true)
const loading = () => document.body.textContent!.includes(language.creatingSuggestions)
const labels = () => [...document.querySelectorAll('[data-label]')].map(item => item.textContent)
const character = (id: string, suggestMessages?: string[]) => ({
    chaId: id, name: id, chatPage: 0, chats: [{ id: id + '-chat', message: [], suggestMessages }],
})

function open(...characters: ReturnType<typeof character>[]) {
    DBState.db = { characters, autoSuggestPrompt: '', subModel: 'synthetic', translator: 'google', autoTranslate: true } as never
    selectedCharID.set(0)
    mounted = mount(Suggestion, { target: document.body, props: {
        send: () => {}, messageInput: () => {}, writeSuggestions, getNavigationGeneration: () => 1,
        readLatestMessages: async () => [{ role: 'user', data: 'Tide?' }],
    } })
    flushSync()
}

beforeEach(() => { mocks.translate.mockImplementation(async (text: string) => text) })
afterEach(async () => {
    await unmount(mounted)
    vi.resetAllMocks()
})

test('drops a request for the character that is no longer open', async () => {
    const answer = deferred<{ type: string, result: string }>()
    mocks.requestChatData.mockReturnValue(answer.promise)
    open(character('first'), character('second'))
    await vi.waitFor(() => expect(mocks.requestChatData).toHaveBeenCalledOnce())
    expect(loading()).toBe(true)

    selectedCharID.set(1)
    flushSync()
    expect(loading()).toBe(false)
    answer.resolve({ type: 'success', result: '- Late' })
    await vi.waitFor(async () => { await answer.promise })
    flushSync()
    expect(writeSuggestions).not.toHaveBeenCalled()
    expect(labels()).toEqual([])
})

test('keeps the translations of the suggestions now shown', async () => {
    const slow = deferred<string>()
    mocks.translate.mockImplementation((text: string) => text === 'one' ? slow.promise : Promise.resolve(text + ' fr'))
    open(character('first', ['one']), character('second', ['two']))
    selectedCharID.set(1)
    flushSync()
    await vi.waitFor(() => { flushSync(); expect(labels()).toEqual(['two fr']) })

    slow.resolve('one fr')
    await slow.promise
    await Promise.resolve()
    flushSync()
    expect(labels()).toEqual(['two fr'])
})

test('asks again only when the reply that finished belongs to the open chat', async () => {
    mocks.requestChatData.mockResolvedValue({ type: 'success', result: '- new' })
    writeSuggestions.mockResolvedValue(true)
    open(character('first', ['former']), character('second'))
    const finish = async (id: string) => {
        const target = { characterId: id, conversationId: id + '-chat' }
        const run = beginGenerationEndRun(target)
        await run.capture(async () => noteGenerationStarted(target))
        run.finish('completed')
        flushSync()
    }
    await finish('second')
    expect(loading()).toBe(false)
    await finish('first')
    expect(loading()).toBe(true)
    await vi.waitFor(() => expect(writeSuggestions).toHaveBeenCalledExactlyOnceWith(['new']))
    expect(mocks.requestChatData).toHaveBeenCalledOnce()
})
