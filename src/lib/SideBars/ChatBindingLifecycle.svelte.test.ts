import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'
import { get, writable, type Writable } from 'svelte/store'
import type { Chat, Message } from 'src/ts/storage/database.svelte'
import { attachHistoryWindow } from 'src/ts/process/historyWindowIndex'
import ChatBindingLifecycle from './ChatBindingLifecycle.svelte'
import { DBState, selectedCharID } from 'src/ts/stores.svelte'
import { doingChat } from 'src/ts/process/generationState'

const mocks = vi.hoisted(() => ({
    windowed: true,
    acquireComplete: vi.fn(),
    openWindow: vi.fn(),
    flush: vi.fn(async () => {}),
    error: vi.fn(),
    // The preset binding the effect last applied, resolved as the database module does.
    bound: undefined as string | null | undefined,
}))
vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    const DBState = $state({ db: {} as any })
    return { DBState, selectedCharID: writable(0) }
})
vi.mock('src/ts/storage/database.svelte', () => ({
    flushEffectiveToggleEdits: () => {},
    deriveEffectiveToggleVariables: () => {},
    applyConversationPresetBinding: async (_db: unknown, chat: Chat | undefined) => {
        // A replacement refuses the read of a bound stub.
        if (get(persistentWorkingSetInputBlocked)) throw new Error('replacement fenced')
        mocks.bound = chat?.promptPresetId || null
    },
}))
vi.mock('src/ts/storage/conversationResidency', () => ({ isConversationSummaryStub: () => false }))
vi.mock('src/ts/process/index.svelte', () => ({
    getHistoryWindowMemoryMode: (historyLimit: boolean) => historyLimit && mocks.windowed ? 'none' : null,
    openSelectedHistoryWindow: mocks.openWindow,
}))
vi.mock('src/ts/storage/persistentDataRuntime.svelte', () => ({
    acquireCompleteConversation: mocks.acquireComplete,
    captureSelectedConversationTarget: () => ({ characterId: 'character', conversationId: 'chat', navigationGeneration: 1 }),
    flushPendingData: mocks.flush,
    persistentWorkingSetInputBlocked: writable(false),
}))
vi.mock('src/ts/alert', () => ({ alertError: mocks.error }))

import { persistentWorkingSetInputBlocked } from 'src/ts/storage/persistentDataRuntime.svelte'
const blocked = persistentWorkingSetInputBlocked as Writable<boolean>

const message = (data: string, role: Message['role'] = 'char'): Message => ({
    data,
    role,
    saying: 'bot',
    chatId: `message:${data}`,
})

// 99 stored messages, then the partial output of a reroll the app did not finish.
function interruptedConversation() {
    const stored = Array.from({ length: 99 }, (_, index) => message(`m${index}`, index % 2 ? 'char' : 'user'))
    stored.push(message('partial'))
    const shell: Chat = {
        id: 'chat',
        message: [],
        name: 'Synthetic',
        note: '',
        localLore: [],
        rerollRecovery: {
            attemptId: 'attempt',
            phase: 'generating',
            startIndex: 99,
            anchorId: 'message:m98',
            original: [message('original')],
            responseCount: 1,
            outputs: { 'message:partial': message('partial') },
        },
    }
    DBState.db = { characters: [{ chaId: 'character', chatPage: 0, chats: [shell] }] } as never
    return { stored, shell: () => DBState.db.characters[0].chats[0] as Chat }
}

let instance: ReturnType<typeof mount> | undefined

beforeEach(() => {
    mocks.windowed = true
    mocks.acquireComplete.mockReset()
    mocks.openWindow.mockReset()
    mocks.flush.mockClear()
    mocks.error.mockReset()
    mocks.bound = undefined
})

afterEach(() => {
    if (instance) unmount(instance)
    instance = undefined
    doingChat.set(false)
    blocked.set(false)
    selectedCharID.set(0)
})

it.each([
    ['its recorded start', 99, [98]],
    ['an earlier place after messages before it were deleted', 160, [100, 84]],
])('recovers an interrupted reroll at %s without loading the conversation', async (_name, startIndex, expectedStarts) => {
    const { stored, shell } = interruptedConversation()
    shell().rerollRecovery!.startIndex = startIndex
    const starts: number[] = []
    const released = vi.fn()
    mocks.acquireComplete.mockImplementation(async () => ({ session: null, release: released }))
    mocks.openWindow.mockImplementation(async ({ tailStart }: { tailStart: (total: number) => number }) => {
        const start = tailStart(stored.length)
        starts.push(start)
        const { message: _message, ...metadata } = structuredClone($state.snapshot(shell()))
        const chat = { ...metadata, message: structuredClone(stored.slice(start)) } as Chat
        attachHistoryWindow(chat, start)
        return {
            chat,
            controller: {
                chat,
                absoluteStartIndex: start,
                isCurrent: () => true,
                applyRange(localStart: number, deleteCount: number, replacement: readonly Message[]) {
                    stored.splice(start + localStart, deleteCount, ...structuredClone([...replacement]))
                    chat.message.splice(localStart, deleteCount, ...structuredClone([...replacement]))
                    if (chat.rerollRecovery) shell().rerollRecovery = structuredClone(chat.rerollRecovery)
                    else delete shell().rerollRecovery
                    return true
                },
                release: () => {},
            },
            release: released,
        }
    })

    instance = mount(ChatBindingLifecycle, { target: document.body })
    await vi.waitFor(() => expect(mocks.flush).toHaveBeenCalledWith('recover-reroll'))
    await vi.waitFor(() => expect(released).toHaveBeenCalledTimes(expectedStarts.length))

    expect(mocks.acquireComplete).not.toHaveBeenCalled()
    expect(starts).toEqual(expectedStarts)
    expect(stored.map((entry) => entry.data)).toEqual([
        ...Array.from({ length: 99 }, (_, index) => `m${index}`),
        'original',
    ])
    expect(shell().rerollRecovery).toBeUndefined()
    expect(mocks.error).not.toHaveBeenCalled()
})

it('recovers over the complete conversation when the loading limit does not apply', async () => {
    mocks.windowed = false
    const { stored, shell } = interruptedConversation()
    let released!: () => void
    const done = new Promise<void>((resolve) => { released = resolve })
    mocks.acquireComplete.mockImplementation(async () => {
        shell().message = structuredClone(stored)
        return { session: null, release: released }
    })

    instance = mount(ChatBindingLifecycle, { target: document.body })
    await done

    expect(mocks.openWindow).not.toHaveBeenCalled()
    expect(mocks.acquireComplete).toHaveBeenCalledWith('recover-reroll', expect.objectContaining({ conversationId: 'chat' }))
    expect(shell().message.map((entry) => entry.data).slice(-2)).toEqual(['m98', 'original'])
    expect(shell().rerollRecovery).toBeUndefined()
    expect(mocks.flush).toHaveBeenCalledWith('recover-reroll')
})

it('applies the selected conversation preset binding, holding it while a request or replacement runs', () => {
    const chat = (id: string, promptPresetId: string) => ({ id, name: id, note: '', localLore: [], message: [], promptPresetId })
    DBState.db = {
        botPresets: [{ id: 'preset-b', name: 'B', mainPrompt: 'B' }],
        characters: [{ chaId: 'character', chatPage: 0, chats: [chat('bound', 'preset-b'), chat('plain', '')] }],
    } as never
    instance = mount(ChatBindingLifecycle, { target: document.body })
    flushSync()
    expect(mocks.bound).toBe('preset-b')

    DBState.db.characters[0].chatPage = 1
    flushSync()
    expect(mocks.bound).toBeNull()

    // The request keeps the preset of the conversation it generates for.
    doingChat.set(true)
    DBState.db.characters[0].chatPage = 0
    flushSync()
    expect(mocks.bound).toBeNull()
    doingChat.set(false)
    flushSync()
    expect(mocks.bound).toBe('preset-b')

    DBState.db.characters[0].chats[0].promptPresetId = ''
    flushSync()
    expect(mocks.bound).toBeNull()
    // A replacement holds the binding until it ends.
    blocked.set(true)
    DBState.db.characters[0].chats[0].promptPresetId = 'preset-b'
    flushSync()
    blocked.set(false)
    flushSync()
    expect(mocks.bound).toBe('preset-b')
    selectedCharID.set(-1)
    flushSync()
    expect(mocks.bound).toBeNull()
})
