import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PersistentDataStore } from './storage/persistentDataStore'
import { openProductionLibrary } from './storage/tests/productionLibraryFixture'

const state = vi.hoisted(() => ({
    store: null as PersistentDataStore | null,
    cleanup: [] as (() => void | Promise<void>)[],
}))

vi.mock('./parser/parser.svelte', async () => (await import('./parser/parser.testSupport')).parserStubModule())
vi.mock('./tokenizer', () => ({ tokenizeAccurate: vi.fn(async () => 0) }))
vi.mock('./gui/receivedDisplaySettings', () => ({ applyReceivedDisplaySettings: vi.fn(async () => undefined) }))
vi.mock('./storage/persistentDataStoreFactory', async (importOriginal) => ({
    ...await importOriginal<typeof import('./storage/persistentDataStoreFactory')>(),
    getPersistentDataStore: () => state.store,
    getRawPersistentDataStore: () => state.store,
}))

afterEach(async () => {
    for (const cleanup of state.cleanup.splice(0).reverse()) await cleanup()
    document.body.replaceChildren()
})

/// Opens the first fixture character in the production runtime with its
/// character tab mounted.
async function openSelectedCharacterTab(name: string) {
    const { initial, store, stores, database } = await openProductionLibrary(name, (value) => {
        state.store = value
    }, (initial) => {
        initial.characters = initial.characters.slice(0, 2)
        initial.characters[0].chats[0].note = 'Synthetic note'
        initial.characterOrder = initial.characters.map((character) => character.chaId)
    })
    const { mount, tick, unmount } = await import('svelte')
    const { get } = await import('svelte/store')
    const characters = await import('./characters')
    const navigation = await import('src/lib/workingSetNavigation')
    const { default: Harness } = await import('src/lib/SideBars/SelectedCharacterNoteHarness.test.svelte')
    const { noteReads } = await import('src/lib/SideBars/SelectedCharacterNoteReader.test.svelte')

    const [selected, other] = initial.characters
    expect(await characters.changeChar(0)).toBe(true)
    expect(get(stores.selectedCharID)).toBe(0)

    // Answers the removal dialog the way its checkbox and confirm button do.
    state.cleanup.push(stores.alertStore.subscribe((data) => {
        if (data.type !== 'checkboxConfirm') return
        data.onCheckboxConfirm?.({ confirmed: true, checked: true })
        queueMicrotask(() => stores.alertStore.set({ type: 'none', msg: '' }))
    }))
    const target = document.createElement('div')
    document.body.append(target)
    const harness = mount(Harness, { target })
    state.cleanup.push(() => unmount(harness))
    await vi.waitFor(() => expect(target.textContent).toContain(selected.name))
    expect(noteReads.at(-1)).toEqual({ id: selected.chaId, stub: false })
    noteReads.length = 0

    return {
        store,
        target,
        selected,
        other,
        noteReads,
        tick,
        removeChar: characters.removeChar,
        clearCharacterSelection: navigation.clearCharacterSelection,
        selectedIndex: () => get(stores.selectedCharID),
        live: () => database.getDatabase(),
    }
}

// The first case transforms the whole runtime graph after resetting modules.
describe('leaving a selected character with its character tab open', { timeout: 30_000 }, () => {
    it('moves it to the trash without the tab reading a released stub', async () => {
        const opened = await openSelectedCharacterTab('selected-removal-trash')

        await opened.removeChar(0, opened.selected.name)
        await opened.tick()

        expect(opened.noteReads).not.toContainEqual(expect.objectContaining({ stub: true }))
        expect(opened.selectedIndex()).toBe(-1)
        expect(opened.target.textContent).toBe('')
        const stored = await opened.store.readCharacter(opened.selected.chaId)
        expect(stored?.value.trashTime).toEqual(expect.any(Number))
        expect((await opened.store.readRoot()).value.characterOrder).toEqual([opened.other.chaId])
        expect(opened.live().characters.find((character) => character.chaId === opened.selected.chaId)?.trashTime)
            .toBe(stored?.value.trashTime)
    })

    it.each(['permanent', 'permanentForce'] as const)('deletes it (%s) without the tab reading a released stub', async (type) => {
        const opened = await openSelectedCharacterTab(`selected-removal-${type}`)

        await opened.removeChar(opened.selected.chaId, opened.selected.name, type)
        await opened.tick()

        expect(opened.noteReads).not.toContainEqual(expect.objectContaining({ stub: true }))
        expect(opened.selectedIndex()).toBe(-1)
        expect(opened.target.textContent).toBe('')
        expect(await opened.store.readCharacter(opened.selected.chaId)).toBeNull()
        expect(opened.live().characters.map((character) => character.chaId)).toEqual([opened.other.chaId])
    })

    it('goes home without the tab reading a released stub', async () => {
        const opened = await openSelectedCharacterTab('selected-removal-home')

        await expect(opened.clearCharacterSelection()).resolves.toBe(true)
        await opened.tick()

        expect(opened.noteReads).not.toContainEqual(expect.objectContaining({ stub: true }))
        expect(opened.selectedIndex()).toBe(-1)
        expect(opened.target.textContent).toBe('')
        expect((await opened.store.readCharacter(opened.selected.chaId))?.value.trashTime).toBeUndefined()
    })
})

describe('leaving a selected character with the real chat view open', { timeout: 120_000 }, () => {
    async function openSelectedChatScreen(name: string, options: { mobile?: boolean } = {}) {
        const { initial, store, stores, database } = await openProductionLibrary(name, (value) => {
            state.store = value
        }, (initial) => {
            initial.hideRealm = true
            initial.characters = initial.characters.slice(0, 2)
            for (const character of initial.characters) character.image = ''
            initial.characters[0].chats[0].message = [
                { role: 'user', data: 'Hello before removal', chatId: 'msg-user-0' },
                { role: 'char', data: 'Reply before removal', chatId: 'msg-char-1' },
            ]
            initial.characterOrder = initial.characters.map((character) => character.chaId)
        })
        const previousResizeObserver = globalThis.ResizeObserver
        globalThis.ResizeObserver = class {
            observe() {}
            unobserve() {}
            disconnect() {}
        } as unknown as typeof ResizeObserver
        state.cleanup.push(() => { globalThis.ResizeObserver = previousResizeObserver })

        const { mount, tick, unmount } = await import('svelte')
        const { get } = await import('svelte/store')
        const characters = await import('./characters')
        const navigation = await import('src/lib/workingSetNavigation')

        const [selected, other] = initial.characters
        expect(await characters.changeChar(0)).toBe(true)
        expect(get(stores.selectedCharID)).toBe(0)

        state.cleanup.push(stores.alertStore.subscribe((data) => {
            if (data.type !== 'checkboxConfirm') return
            data.onCheckboxConfirm?.({ confirmed: true, checked: true })
            queueMicrotask(() => stores.alertStore.set({ type: 'none', msg: '' }))
        }))

        const target = document.createElement('div')
        target.style.height = '800px'
        document.body.append(target)

        if (options.mobile) {
            const { default: MobileBody } = await import('src/lib/Mobile/MobileBody.svelte')
            stores.MobileGUI.set(true)
            stores.MobileGUIStack.set(1)
            stores.MobileSideBar.set(2)
            const body = mount(MobileBody, { target })
            state.cleanup.push(() => {
                stores.MobileSideBar.set(0)
                stores.MobileGUI.set(false)
                return unmount(body)
            })
            await tick()
            await vi.waitFor(() => expect(target.querySelector('input[placeholder="Character Name"]')).not.toBeNull())
        } else {
            const { default: ChatScreen } = await import('src/lib/ChatScreens/ChatScreen.svelte')
            const screen = mount(ChatScreen, { target })
            state.cleanup.push(() => unmount(screen))
            await tick()
            await vi.waitFor(() => {
                expect(target.querySelector('.default-chat-screen')).not.toBeNull()
                expect(target.querySelector('.default-chat-screen .button-icon-remove')).not.toBeNull()
            }, { timeout: 10_000 })
        }

        return {
            store,
            stores,
            target,
            selected,
            other,
            tick,
            changeChar: characters.changeChar,
            removeChar: characters.removeChar,
            clearCharacterSelection: navigation.clearCharacterSelection,
            selectedIndex: () => get(stores.selectedCharID),
            mobileSideBar: () => get(stores.MobileSideBar),
            live: () => database.getDatabase(),
        }
    }

    it.each(['normal', 'permanent'] as const)(
        'removes the selected character (%s) without crashing mounted chat rows or leaving the chat visible',
        async (type) => {
            const opened = await openSelectedChatScreen(`selected-chat-removal-${type}`)

            await opened.removeChar(opened.selected.chaId, opened.selected.name, type)
            await opened.tick()

            expect(opened.selectedIndex()).toBe(-1)
            expect(opened.target.querySelector('.default-chat-screen')).toBeNull()
            if (type === 'normal') {
                const stored = await opened.store.readCharacter(opened.selected.chaId)
                expect(stored?.value.trashTime).toEqual(expect.any(Number))
            } else {
                expect(await opened.store.readCharacter(opened.selected.chaId)).toBeNull()
            }
        },
    )

    it('closes the input menu when a removed character is replaced by another selection', async () => {
        const opened = await openSelectedChatScreen('selected-chat-menu')
        const { language } = await import('src/lang')
        const menuVisible = () => [...opened.target.querySelectorAll('.default-chat-screen span')]
            .some((span) => span.textContent === language.postFile)
        opened.target.querySelector<HTMLButtonElement>('.button-icon-send + button')!.click()
        await opened.tick()
        expect(menuVisible()).toBe(true)

        await opened.removeChar(0, opened.selected.name)
        expect(opened.selectedIndex()).toBe(-1)
        const next = opened.live().characters.findIndex(character => character.chaId === opened.other.chaId)
        expect(await opened.changeChar(next)).toBe(true)
        await opened.tick()
        expect(opened.target.querySelector('.button-icon-send')).not.toBeNull()
        expect(menuVisible()).toBe(false)
    })

    it('leaves the selected character for home without crashing mounted chat rows', async () => {
        const opened = await openSelectedChatScreen('selected-chat-home')
        const { language } = await import('src/lang')
        const { acquireCompleteConversation } = await import('./storage/persistentDataRuntime.svelte')
        const unread = () => [...opened.target.querySelectorAll('button')]
            .some((button) => button.textContent?.trim() === language.newMessage)
        opened.live().autoScrollToNewMessage = true
        opened.live().alwaysScrollToNewMessage = false
        opened.live().newMessageButtonStyle = 'bottom-center'
        // Place incoming messages below the visible chat while the reader is scrolled up.
        const rect = HTMLElement.prototype.getBoundingClientRect
        const layout = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            if (this.dataset.chatRenderKey) return new DOMRect(0, 1200, 600, 300)
            if (this.classList.contains('default-chat-screen')) return new DOMRect(0, 0, 600, 800)
            return rect.call(this)
        })
        state.cleanup.push(() => { layout.mockRestore() })
        const lease = await acquireCompleteConversation('bound-editor')
        try {
            await opened.tick()
            lease.session.append({ role: 'char', chatId: 'msg-unread', data: 'Unread reply' })
            opened.stores.ReloadChatPointer.set({})
            await vi.waitFor(() => expect(unread()).toBe(true))
        } finally {
            lease.release()
        }

        await expect(opened.clearCharacterSelection()).resolves.toBe(true)
        await opened.tick()

        expect(opened.selectedIndex()).toBe(-1)
        expect(opened.target.querySelector('.default-chat-screen')).toBeNull()
        expect(unread()).toBe(false)
    })

    it('explains why a confirmed deletion cannot proceed during generation', async () => {
        const opened = await openSelectedChatScreen('selected-mobile-busy', { mobile: true })
        const { get } = await import('svelte/store')
        const { language } = await import('src/lang')
        const { reserveGeneration } = await import('./process/generationState')
        opened.stores.CharConfigSubMenu.set(6)
        await opened.tick()
        const generation = reserveGeneration()
        expect(generation).not.toBeNull()
        try {
            await opened.tick()
            const remove = [...opened.target.querySelectorAll('button')]
                .find((button) => button.textContent?.trim() === language.removeCharacter)
            remove!.click()
            await vi.waitFor(() => expect(get(opened.stores.alertStore)).toMatchObject({
                type: 'toast', msg: language.navigationBlockedWhileGenerating,
            }))
            expect(opened.selectedIndex()).toBe(0)
            expect(opened.mobileSideBar()).toBe(2)
            expect((await opened.store.readCharacter(opened.selected.chaId))?.value.trashTime).toBeUndefined()
        } finally {
            generation?.release()
        }
    })

    it('closes the mobile character editor when removing the selected character', async () => {
        const opened = await openSelectedChatScreen('selected-mobile-removal', { mobile: true })

        await opened.removeChar(0, opened.selected.name, 'normal')
        await opened.tick()

        expect(opened.selectedIndex()).toBe(-1)
        expect(opened.mobileSideBar()).toBe(0)
        expect(opened.target.querySelector('input[placeholder="Character Name"]')).toBeNull()
    })
})
