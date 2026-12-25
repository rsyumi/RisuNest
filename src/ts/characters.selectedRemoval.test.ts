import { languageEnglish } from 'src/lang/en'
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

describe('removing characters while the save queue is busy', { timeout: 30_000 }, () => {
    it('deletes each confirmed character although others are deleted and opened before the queue is free', async () => {
        const { store, stores, database } = await openProductionLibrary('queued-removals', (value) => {
            state.store = value
        }, (initial) => {
            const [base] = initial.characters
            initial.characters = ['first', 'second', 'third', 'kept'].map((id) => ({
                ...structuredClone(base), chaId: id, name: id,
                chats: base.chats.map((chat, index) => ({ ...structuredClone(chat), id: `${id}-chat-${index}` })),
            })) as typeof initial.characters
            initial.characterOrder = initial.characters.map((character) => character.chaId)
        })
        const { get } = await import('svelte/store')
        const characters = await import('./characters')
        const { getPersistentDataRuntime } = await import('./storage/persistentDataRuntime.svelte')
        const live = () => database.getDatabase().characters.map((character) => character.chaId)
        expect(await characters.changeChar(0)).toBe(true)
        let free!: () => void
        const busy = new Promise<void>((resolve) => { free = resolve })
        const held = getPersistentDataRuntime().runStorageOnlyMutation(async (revision) => { await busy; return revision })

        const removals = [
            characters.removeConfirmedCharacter('first', 'permanent'),
            characters.removeConfirmedCharacter('second', 'permanent'),
            characters.deleteConfirmedCharacters(['third']),
        ]
        const opened = characters.changeChar(3)
        await new Promise((resolve) => setTimeout(resolve, 20))
        // A removal is listed until it is stored, so an app killed here never brings one back.
        expect(live()).toEqual(['first', 'second', 'third', 'kept'])
        free()

        expect(await Promise.all(removals)).toEqual(['removed', 'removed', 1])
        expect(await opened).toBe(true)
        await held
        expect(live()).toEqual(['kept'])
        expect(database.getDatabase().characters[get(stores.selectedCharID)]?.chaId).toBe('kept')
        for (const id of ['first', 'second', 'third']) expect(await store.readCharacter(id)).toBeNull()
        expect((await store.readRoot()).value.characterOrder).toEqual(['kept'])
    })
})

describe('leaving a selected character with the real chat view open', { timeout: 120_000 }, () => {
    async function openSelectedChatScreen(name: string, options: { mobile?: boolean; manualConfirm?: boolean } = {}) {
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
            if (data.type !== 'checkboxConfirm' || options.manualConfirm) return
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
            await vi.waitFor(() => expect(target.querySelector(`input[placeholder="${languageEnglish.editorText.charName}"]`)).not.toBeNull())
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

    it.each(['desktop', 'mobile'])('hides stale %s controls when a replacement library lacks the selected index', async (layout) => {
        const mobile = layout === 'mobile'
        const opened = await openSelectedChatScreen('selected-replacement-' + layout, { mobile })
        const { mount, unmount } = await import('svelte')
        const { language } = await import('src/lang')
        const { setDatabaseLite } = await import('./storage/database.svelte')
        const target = opened.target
        if (mobile) {
            const { default: MobileHeader } = await import('src/lib/Mobile/MobileHeader.svelte')
            const { default: MobileFooter } = await import('src/lib/Mobile/MobileFooter.svelte')
            const header = mount(MobileHeader, { target })
            const footer = mount(MobileFooter, { target })
            state.cleanup.push(() => unmount(header), () => unmount(footer))
        } else {
            const { default: Sidebar } = await import('src/lib/SideBars/Sidebar.svelte')
            opened.stores.botMakerMode.set(true)
            const sidebar = mount(Sidebar, { target })
            state.cleanup.push(() => unmount(sidebar))
        }
        const editor = () => target.querySelector(`input[placeholder="${languageEnglish.editorText.charName}"]`)
        const hasButton = (label: string) => [...target.querySelectorAll('button')].some(button => button.textContent?.trim() === label)
        await vi.waitFor(() => expect(editor()).not.toBeNull())
        expect(hasButton(language.Chat)).toBe(true)
        if (mobile) expect(hasButton(language.basicInfo)).toBe(true)
        setDatabaseLite({ ...opened.live(), characters: [], characterOrder: [] })
        await opened.tick()
        expect(opened.selectedIndex()).toBe(0)
        expect(editor()).toBeNull()
        expect(target.querySelector('.default-chat-screen')).toBeNull()
        expect(hasButton(language.Chat)).toBe(false)
        if (mobile) {
            expect([...target.querySelectorAll('input')].some(input => input.placeholder === language.search + '...')).toBe(true)
            expect(hasButton(language.basicInfo)).toBe(false)
            expect(hasButton(language.settings)).toBe(true)
        }
    })

    it('dismisses a message popup when its row leaves the screen', async () => {
        const opened = await openSelectedChatScreen('selected-chat-popup')
        const { mount, unmount } = await import('svelte')
        const { default: PopupList } = await import('src/lib/UI/PopupList.svelte')
        const popup = mount(PopupList, { target: opened.target })
        state.cleanup.push(() => unmount(popup))
        opened.target.querySelector<HTMLButtonElement>('.button-icon-menu')!.click()
        await vi.waitFor(() => expect(opened.target.querySelector('.button-icon-branch')).not.toBeNull())

        expect(await opened.clearCharacterSelection()).toBe(true)
        await opened.tick()
        expect(opened.target.querySelector('.button-icon-branch')).toBeNull()
    })

    it('keeps the conversation list closed when opening a new character after going home', async () => {
        const opened = await openSelectedChatScreen('selected-chat-list')
        const { language } = await import('src/lang')
        opened.live().showMenuChatList = true
        opened.target.querySelector<HTMLButtonElement>('.button-icon-send + button')!.click()
        await opened.tick()
        const list = [...opened.target.querySelectorAll('.default-chat-screen span')]
            .find(span => span.textContent === language.chatList)
        list!.parentElement!.click()
        const listVisible = () => [...opened.target.querySelectorAll('[role="dialog"]')]
            .some(dialog => dialog.getAttribute('aria-label') === language.chatList)
        await vi.waitFor(() => expect(listVisible()).toBe(true))

        expect(await opened.clearCharacterSelection()).toBe(true)
        await opened.tick()
        expect(listVisible()).toBe(false)
        expect(await opened.changeChar(1)).toBe(true)
        await opened.tick()
        expect(opened.target.querySelector('.button-icon-send')).not.toBeNull()
        expect(listVisible()).toBe(false)
    })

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

    it.each(['before', 'during'])('refuses deletion when generation starts %s confirmation', async (timing) => {
        const opened = await openSelectedChatScreen('selected-mobile-busy-' + timing, { mobile: true, manualConfirm: true })
        const { get } = await import('svelte/store')
        const { language } = await import('src/lang')
        const { reserveGeneration } = await import('./process/generationState')
        opened.stores.CharConfigSubMenu.set(6)
        await opened.tick()
        const remove = [...opened.target.querySelectorAll('button')]
            .find((button) => button.textContent?.trim() === language.removeCharacter)!
        const alerts = opened.stores.alertStore
        if (timing === 'during') {
            remove.click()
            expect(get(alerts).type).toBe('checkboxConfirm')
        }
        const generation = reserveGeneration()
        expect(generation).not.toBeNull()
        try {
            await opened.tick()
            if (timing === 'before') {
                remove.click()
                expect(get(alerts).type).toBe('toast')
            } else {
                get(alerts).onCheckboxConfirm?.({ confirmed: true, checked: true })
                alerts.set({ type: 'none', msg: '' })
            }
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

    it.each(['missing', 'error'])('returns to the mobile editor after an unsuccessful removal (%s)', async (outcome) => {
        const opened = await openSelectedChatScreen('selected-mobile-save-' + outcome, { mobile: true })
        if (outcome === 'missing') {
            const { removeConfirmedCharacter } = await import('./characters')
            expect(await removeConfirmedCharacter('no-longer-stored', 'normal')).toBe('missing')
        } else {
            const commit = opened.store.commit.bind(opened.store)
            const failed = vi.spyOn(opened.store, 'commit').mockImplementation(async input => {
                if (opened.selectedIndex() < 0) throw new Error('Synthetic storage failure')
                return commit(input)
            })
            state.cleanup.push(() => { failed.mockRestore() })
            await expect(opened.removeChar(0, opened.selected.name)).rejects.toThrow('Synthetic storage failure')
        }

        expect((await opened.store.readCharacter(opened.selected.chaId))?.value.trashTime).toBeUndefined()
        expect(opened.selectedIndex()).toBe(0)
        expect(opened.mobileSideBar()).toBe(2)
        await vi.waitFor(() => expect(opened.target.querySelector<HTMLInputElement>(`input[placeholder="${languageEnglish.editorText.charName}"]`)?.value)
            .toBe(opened.selected.name))
    })

    it('closes the mobile character editor when removing the selected character', async () => {
        const opened = await openSelectedChatScreen('selected-mobile-removal', { mobile: true })

        await opened.removeChar(0, opened.selected.name, 'normal')
        await opened.tick()

        expect(opened.selectedIndex()).toBe(-1)
        expect(opened.mobileSideBar()).toBe(0)
        expect(opened.target.querySelector(`input[placeholder="${languageEnglish.editorText.charName}"]`)).toBeNull()
    })
})
