// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import {
    bootChatInteractionApp, interactionCharacterId, interactionConversationId, interactionSiblingId,
} from './chatInteractionApp.testSupport'
import type { Message } from 'src/ts/storage/database.svelte'

let app: Awaited<ReturnType<typeof bootChatInteractionApp>> | undefined
let mounted: Record<string, any> | undefined
let target: HTMLDivElement
let disposeToggleObserver: (() => void) | undefined
let bindingLifecycle: Record<string, any> | undefined
let releaseComplete: (() => void) | undefined

// The UI starts sidebar and chat list edits without awaiting them, and each one is a
// store round trip. Recording every edit where it starts lets a test await that edit
// and then assert its result, instead of polling for the result against a clock.
const startedEdits: { name: string, done: Promise<unknown> }[] = []
let editWaiters: (() => void)[] = []
function recordEdit<T>(name: string, done: Promise<T>): Promise<T> {
    startedEdits.push({ name, done })
    for (const wake of editWaiters.splice(0)) wake()
    return done
}
async function finishedEdit(name: string) {
    for (;;) {
        const index = startedEdits.findIndex((edit) => edit.name === name)
        if (index !== -1) {
            await startedEdits.splice(index, 1)[0].done
            return
        }
        await new Promise<void>((resolve) => editWaiters.push(resolve))
    }
}
// Registered before every boot so each boot's module graph gets its own recorders.
function recordEditsOfNextBoot() {
    vi.doMock('src/ts/chatBindings.svelte', async (importOriginal) => {
        const actual = await importOriginal<typeof import('src/ts/chatBindings.svelte')>()
        return {
            ...actual,
            saveChatBinding: () => recordEdit('chat-binding', actual.saveChatBinding()),
        } satisfies typeof actual
    })
    vi.doMock('src/ts/characters', async (importOriginal) => {
        const actual = await importOriginal<typeof import('src/ts/characters')>()
        return {
            ...actual,
            editSelectedChatList: (...args: Parameters<typeof actual.editSelectedChatList>) =>
                recordEdit(args[1], actual.editSelectedChatList(...args)),
        }
    })
    vi.doMock('src/ts/sidebarToggles', async (importOriginal) => {
        const actual = await importOriginal<typeof import('src/ts/sidebarToggles')>()
        return {
            ...actual,
            setToggleValue: (...args: Parameters<typeof actual.setToggleValue>) =>
                recordEdit('toggle-value', actual.setToggleValue(...args)),
            removeLocalToggleValue: (...args: Parameters<typeof actual.removeLocalToggleValue>) =>
                recordEdit('remove-local-toggle-value', actual.removeLocalToggleValue(...args)),
            setLocalToggleMode: (...args: Parameters<typeof actual.setLocalToggleMode>) =>
                recordEdit('local-toggle-mode', actual.setLocalToggleMode(...args)),
            setCharacterMemory: (...args: Parameters<typeof actual.setCharacterMemory>) =>
                recordEdit('character-memory', actual.setCharacterMemory(...args)),
        }
    })
    vi.doMock('src/ts/moduleScopes', async (importOriginal) => {
        const actual = await importOriginal<typeof import('src/ts/moduleScopes')>()
        return {
            ...actual,
            setModuleScopes: (...args: Parameters<typeof actual.setModuleScopes>) =>
                recordEdit('module-scope', actual.setModuleScopes(...args)),
        } satisfies typeof actual
    })
}

// The first boot transforms the whole app graph. Paying that once here keeps it
// out of the first test's own time budget.
beforeAll(async () => {
    const warm = await bootChatInteractionApp()
    await import('./ChatInteractionSurfaces.test.svelte')
    warm.restore()
}, 180_000)

beforeEach(() => {
    target = document.createElement('div')
    target.style.height = '800px'
    document.body.append(target)
    vi.stubGlobal('ResizeObserver', class {
        observe() {}
        unobserve() {}
        disconnect() {}
    })
})

afterEach(async () => {
    disposeToggleObserver?.()
    disposeToggleObserver = undefined
    if (bindingLifecycle && app) await app.svelte.unmount(bindingLifecycle)
    bindingLifecycle = undefined
    releaseComplete?.()
    releaseComplete = undefined
    if (mounted && app) await app.svelte.unmount(mounted)
    mounted = undefined
    app?.restore()
    app = undefined
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.doUnmock('src/ts/translator/translator')
    document.body.replaceChildren()
    startedEdits.length = 0
    editWaiters = []
})

function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => { resolve = done })
    return { promise, resolve }
}

async function mountSurface(
    surface: 'desktop' | 'mobile' | 'bookmark',
    options?: Parameters<typeof bootChatInteractionApp>[0],
) {
    recordEditsOfNextBoot()
    app = await bootChatInteractionApp(options)
    expect(app.runtime.getSelectedConversationMode()).toBe('windowed')
    const { default: Harness } = await import('./ChatInteractionSurfaces.test.svelte')
    mounted = app.svelte.mount(Harness, { target, props: { surface } })
    await app.svelte.tick()
    return app
}

function chatRow(index: number) { return target.querySelector(`.default-chat-screen [data-index="${index}"]`) }
function rows() { return [...target.querySelectorAll<HTMLElement>('.default-chat-screen [data-chat-probe]')] }
async function waitForLatest() {
    await vi.waitFor(() => {
        expect(chatRow(4999)).not.toBeNull()
        const containers = [...target.querySelectorAll<HTMLElement>('.default-chat-screen [data-chat-render-key]')]
        expect(containers.every((node) => node.children.length > 0)).toBe(true)
        expect(containers.some((node) => node.hasAttribute('data-chat-mount-pending'))).toBe(false)
    }, { timeout: 5000 })
    expect(rows().length).toBeLessThanOrEqual(64)
}
function folder(id: string) {
    const index = app!.selected().chatFolders!.findIndex((item) => item.id === id)
    const element = target.querySelector<HTMLElement>(`[data-risu-chat-folder-idx="${index}"]`)
    expect(element).not.toBeNull()
    return element!
}
function changeInput(input: HTMLInputElement, value: string) {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
}

it('navigates from a production persistent bookmark to its mounted distant viewport row', async () => {
    const current = await mountSurface('bookmark')
    await waitForLatest()
    expect(chatRow(123)).toBeNull()
    const capturedKinds: string[] = []
    const unsubscribe = current.stores.ScrollToMessageStore.subscribe((value) => {
        if (value) capturedKinds.push(value.kind)
    })
    const align = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
    try {
        current.stores.bookmarkListOpen.set(true)
        const navigationButton = () => target.querySelector<HTMLButtonElement>('[data-interaction-bookmarks] [role="button"] button[title]')
        await vi.waitFor(() => expect(navigationButton()).not.toBeNull())
        align.mockClear()
        navigationButton()!.click()
        await vi.waitFor(() => expect(chatRow(123)?.getAttribute('data-message'))
            .toBe('Synthetic interaction row 123'), { timeout: 5000 })
        await vi.waitFor(() => expect(align).toHaveBeenCalled())
        expect(align).toHaveBeenCalledWith({ behavior: 'instant', block: 'start' })
        expect(align.mock.contexts).toContain(chatRow(123)?.closest('[data-chat-render-key]'))
        expect(capturedKinds).toEqual(['persistent'])
        expect(get(current.stores.bookmarkListOpen)).toBe(false)
        expect(current.runtime.getSelectedConversationMode()).toBe('windowed')
        expect(current.completeLeases).not.toHaveBeenCalled()
        expect(current.fullReads).toEqual([])
        expect(rows().length).toBeLessThanOrEqual(64)
    } finally { unsubscribe() }
}, 60_000)

/** Opens the bookmark list and the bookmarked message in it. */
async function openBookmark(current: NonNullable<typeof app>, text: string) {
    const find = <T extends HTMLElement>(selector: string) => target.querySelector<T>(`[data-interaction-bookmarks] ${selector}`)
    current.stores.bookmarkListOpen.set(true)
    await vi.waitFor(() => expect(find('[role="button"]')).not.toBeNull())
    find('[role="button"]')!.click()
    await vi.waitFor(() => expect(find('.chattext')?.textContent?.trim()).toBe(text), { timeout: 5000 })
    expect(current.runtime.getSelectedConversationMode()).toBe('windowed')
    return find
}

it('shows a bookmarked message of a chat that is not loaded whole, and stores its edit', async () => {
    const current = await mountSurface('bookmark', { realChat: true, root: { risunestChatEditPopup: false } })
    await vi.waitFor(() => expect(target.querySelector('[data-chat-id="interaction-4999"]')).not.toBeNull(), { timeout: 5000 })
    const find = await openBookmark(current, 'Synthetic interaction row 123')

    find('.button-icon-edit')!.click()
    await vi.waitFor(() => expect(find('.message-edit-area')).not.toBeNull())
    const editor = find<HTMLTextAreaElement>('.message-edit-area')!
    editor.value = 'Edited in the bookmark'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    find('.button-icon-edit')!.click()
    await vi.waitFor(async () => {
        await current.runtime.flushPendingData('bookmark-edit')
        const stored = (await current.raw.readConversationWindow({
            characterId: interactionCharacterId, conversationId: interactionConversationId, startIndex: 122, limit: 3,
        }))!.value.messages
        expect(stored.map((message) => message.data)).toEqual(['Synthetic interaction row 122', 'Edited in the bookmark', 'Synthetic interaction row 124'])
    }, { timeout: 5000 })
    await vi.waitFor(() => expect(find('.chattext')?.textContent?.trim()).toBe('Edited in the bookmark'), { timeout: 5000 })
}, 60_000)

/** A short chat whose sixth message is bookmarked. */
async function mountBookmarkedChat(popup: boolean) {
    const messages: Message[] = Array.from({ length: 10 }, (_, index) => ({
        role: index % 2 ? 'char' : 'user', data: `open ${index}`, chatId: `interaction-${118 + index}`,
    }))
    const current = await mountSurface('bookmark', { realChat: true, messages, root: { risunestChatEditPopup: popup, askRemoval: false } })
    const removeButton = (chatId: string) => target.querySelector<HTMLElement>(`.default-chat-screen [data-chat-id="${chatId}"] .button-icon-remove`)
    await vi.waitFor(() => expect(removeButton('interaction-120')).not.toBeNull(), { timeout: 5000 })
    return {
        current, removeButton, texts: messages.map((message) => message.data),
        async stored(conversationId = interactionConversationId) {
            await current.runtime.flushPendingData('bookmark-edit')
            return (await current.raw.readConversation(interactionCharacterId, conversationId))!.value.message.map((message) => message.data)
        },
        async type(find: Awaited<ReturnType<typeof openBookmark>>, text: string) {
            find('.button-icon-edit')!.click()
            await vi.waitFor(() => expect(find('.message-edit-area')).not.toBeNull())
            const editor = find<HTMLTextAreaElement>('.message-edit-area')!
            editor.value = text
            editor.dispatchEvent(new Event('input', { bubbles: true }))
        },
    }
}

it('refuses to store the popup editor of a bookmark in a copy of its chat', async () => {
    const { current, texts, stored } = await mountBookmarkedChat(true)
    const { changeChatTo } = await import('src/ts/globalApi.svelte')
    const { textEditorPopup } = await import('src/ts/gui/textEditorPopup.svelte')
    const { language } = await import('src/lang')
    expect(await current.characters.duplicateChat(interactionCharacterId, interactionConversationId)).toBe(true)
    const copyId = current.selected().chats.find((chat) => chat.id !== interactionConversationId)!.id!
    expect(await changeChatTo(interactionConversationId)).toBe(true)
    const find = await openBookmark(current, 'open 5')
    find('.button-icon-edit')!.click()
    await vi.waitFor(() => expect(textEditorPopup.request).not.toBeNull())
    const popup = textEditorPopup.request!

    expect(await changeChatTo(copyId)).toBe(true)
    expect(await popup.save('typed text')).toBe(false)

    expect(get(current.stores.alertStore)).toMatchObject({ type: 'toast', msg: language.chatMessageActionFailed })
    expect(await stored(copyId)).toEqual(texts)
    expect(await stored()).toEqual(texts)
}, 60_000)

it('shows the edited text of a bookmark that reads another message', async () => {
    const { current, texts, stored, type } = await mountBookmarkedChat(false)
    const find = await openBookmark(current, 'open 5')
    const row = find('.chattext')!.closest('[data-chat-id]')!
    await type(find, 'then {{lastmessage}}')
    find('.button-icon-edit')!.click()

    await vi.waitFor(async () => expect(await stored()).toEqual(texts.with(5, 'then {{lastmessage}}')), { timeout: 5000 })
    await vi.waitFor(() => expect(find('.chattext')?.textContent?.trim()).toBe('then open 9'), { timeout: 5000 })
    // Not made anew, which would show the loading sign in its place.
    expect(row.isConnected).toBe(true)
}, 60_000)

it('keeps and stores the text of an open bookmark editor when another message is deleted', async () => {
    const { current, removeButton, texts, stored, type } = await mountBookmarkedChat(false)
    const find = await openBookmark(current, 'open 5')
    await type(find, 'typed text')

    removeButton('interaction-120')!.click()
    const kept = texts.filter((text) => text !== 'open 2')
    await vi.waitFor(async () => expect(await stored()).toEqual(kept), { timeout: 5000 })
    expect(find<HTMLTextAreaElement>('.message-edit-area')?.value).toBe('typed text')
    find('.button-icon-edit')!.click()

    await vi.waitFor(async () => expect(await stored()).toEqual(kept.with(4, 'typed text')), { timeout: 5000 })
}, 60_000)

it.each(['desktop', 'mobile'] as const)('browses and edits the mounted %s chat list without a full-history lease', async (surface) => {
    const current = await mountSurface(surface)
    await waitForLatest()
    const originalRows = rows()
    if (surface === 'mobile') current.stores.MobileSideBar.set(1)
    else mounted!.showMenu(true)
    await vi.waitFor(() => expect(target.querySelector('[data-risu-chat-folder-idx]')).not.toBeNull())
    expect(current.completeLeases).not.toHaveBeenCalled()
    expect(current.fullReads).toEqual([])
    expect(current.runtime.getSelectedConversationMode()).toBe('windowed')

    if (surface === 'mobile') current.stores.MobileSideBar.set(0)
    else mounted!.showMenu(false)
    await current.svelte.tick()
    await waitForLatest()
    const retained = rows().filter((node) => originalRows.includes(node)).length
    if (surface === 'desktop') expect(retained).toBe(originalRows.length)
    else expect(retained).toBe(0) // MobileBody intentionally replaces the chat surface while its menu is open.

    if (surface === 'mobile') current.stores.MobileSideBar.set(1)
    else mounted!.showMenu(true)
    await vi.waitFor(() => expect(target.querySelector('[data-risu-chat-folder-idx]')).not.toBeNull())

    // Enter the real shared folder/chat name editor and commit both metadata fields.
    folder('folder-a').querySelectorAll<HTMLElement>('[role="button"]')[1].click()
    await current.svelte.tick()
    changeInput(folder('folder-a').querySelector<HTMLInputElement>('input')!, 'Renamed folder')
    await finishedEdit('edit-chat-folder')
    expect(current.selected().chatFolders![0].name).toBe('Renamed folder')
    changeInput(target.querySelector<HTMLInputElement>('[data-risu-chat-idx="0"] input')!, 'Renamed conversation')
    await finishedEdit('rename-chat')
    expect(current.selected().chats[0].name).toBe('Renamed conversation')
    await current.runtime.flushPendingData('mounted-menu-edits')

    if (surface === 'mobile') current.stores.MobileSideBar.set(0)
    else mounted!.showMenu(false)
    await current.svelte.tick()
    await waitForLatest()
    const activeInstanceIds = current.chatMountProbe.mounts
        .filter(({ instanceId }) => !current.chatMountProbe.unmounts.includes(instanceId))
        .map(({ instanceId }) => instanceId).sort((left, right) => left - right)
    expect(activeInstanceIds).toEqual(rows().map((node) => Number(node.dataset.chatProbe)).sort((left, right) => left - right))
    expect(current.completeLeases).not.toHaveBeenCalled()
    expect(current.fullReads).toEqual([])
    expect(current.runtime.captureSelectedConversationAuthority()?.totalMessages).toBe(5000)
    const savedCharacter = await current.raw.readCharacter(interactionCharacterId)
    const savedConversation = await current.raw.readConversationMetadata(interactionCharacterId, interactionConversationId)
    expect(savedCharacter?.value.chatFolders?.[0].name).toBe('Renamed folder')
    expect(savedConversation?.value.conversation.name).toBe('Renamed conversation')
    expect(savedConversation?.value.totalMessages).toBe(5000)
}, 60_000)

it.each([
    { surface: 'desktop', mode: 'windowed' },
    { surface: 'mobile', mode: 'windowed' },
    { surface: 'desktop', mode: 'complete' },
] as const)('saves the $surface chat list toggle edits of a $mode conversation', async ({ surface, mode }) => {
    const current = await mountSurface(surface)
    await waitForLatest()
    if (mode === 'complete') {
        const lease = await current.runtime.acquireCompleteConversation('synthetic-toggle-binding')
        releaseComplete = () => lease.release()
        expect(current.runtime.getSelectedConversationMode()).toBe('complete')
    }
    const { language } = await import('src/lang')
    const db = current.database.getDatabase()
    db.customPromptTemplateToggle = 'probe=Probe toggle'
    db.hypaV3 = true
    if (surface === 'mobile') current.stores.MobileSideBar.set(1)
    else mounted!.showMenu(true)
    const toggleSwitch = async (name: string) => {
        let input: HTMLInputElement | null = null
        await vi.waitFor(() => {
            const label = [...target.querySelectorAll('label')].find((node) => node.textContent?.trim() === name)
            input = label ? target.querySelector<HTMLInputElement>(`#${CSS.escape(label.getAttribute('for')!)}`) : null
            expect(input?.disabled).toBe(false)
        })
        input!.click()
    }
    const selectedChat = () => current.selected().chats[current.selected().chatPage]
    const savedChat = async () =>
        (await current.raw.readConversationMetadata(interactionCharacterId, interactionConversationId))?.value.conversation

    await toggleSwitch(language.localToggles)
    await finishedEdit('local-toggle-mode')
    expect(selectedChat().useLocallySetGlobalVariables).toBe(true)
    await toggleSwitch('Probe toggle')
    await finishedEdit('toggle-value')
    expect(selectedChat().GLGlobalVariables?.toggle_probe).toBe('1')
    await current.runtime.flushPendingData('sidebar-local-toggles')
    expect((await savedChat())?.useLocallySetGlobalVariables).toBe(true)
    expect((await savedChat())?.GLGlobalVariables?.toggle_probe).toBe('1')
    expect(db.globalChatVariables.toggle_probe).toBeUndefined()

    await toggleSwitch(language.localToggles)
    await finishedEdit('local-toggle-mode')
    expect(selectedChat().useLocallySetGlobalVariables).toBe(false)
    const pin = await vi.waitFor(() => {
        const button = [...target.querySelectorAll('button')].find((node) => node.textContent?.trim() === '📌')
        expect(button).toBeDefined()
        return button!
    })
    pin.click()
    await finishedEdit('remove-local-toggle-value')
    expect(selectedChat().GLGlobalVariables?.toggle_probe).toBeUndefined()
    await current.runtime.flushPendingData('sidebar-unpin-toggle')
    expect((await savedChat())?.useLocallySetGlobalVariables).toBe(false)
    expect((await savedChat())?.GLGlobalVariables?.toggle_probe).toBeUndefined()
    if (mode === 'windowed') expect(current.fullReads).toEqual([])

    const { default: BindingLifecycle } = await import('../SideBars/ChatBindingLifecycle.svelte')
    bindingLifecycle = current.svelte.mount(BindingLifecycle, { target })
    db.globalChatVariables.toggle_probe = '0'
    await current.svelte.tick()
    target.querySelector<HTMLButtonElement>(`button[title="${language.bindToggles}"]`)!.click()
    await finishedEdit('chat-binding')
    expect((await savedChat())?.savedToggleValues).toEqual({ toggle_probe: '0' })
    const save = () => target.querySelector<HTMLButtonElement>(`button[title="${language.saveToggleChanges}"]`)!
    await vi.waitFor(() => expect(save().disabled).toBe(true))
    await toggleSwitch('Probe toggle')
    await current.svelte.tick()
    expect(save().disabled).toBe(false)
    expect(save().textContent).toContain('(1)')
    expect(db.globalChatVariables.toggle_probe).toBe('0')

    const { observePersistentSaveChanges } = await import('src/ts/storage/persistentSaveObserver.svelte')
    disposeToggleObserver = observePersistentSaveChanges({
        readDatabase: () => current.database.getDatabase(),
        readSelectedCharacter: current.selected,
        markDirty: bytes => current.runtime.markPersistentDataDirty(bytes),
    })
    const nextJailbreak = !db.jailbreakToggle
    db.jailbreakToggle = nextJailbreak
    await current.svelte.tick()
    await vi.waitFor(async () => expect((await current.raw.readRoot()).value.jailbreakToggle).toBe(nextJailbreak), { timeout: 5000 })
    expect((await savedChat())?.savedToggleValues).toEqual({ toggle_probe: '0' })
    expect(db.globalChatVariables.toggle_probe).toBe('0')
    expect(save().disabled).toBe(false)
    save().click()
    await finishedEdit('chat-binding')
    expect((await savedChat())?.savedToggleValues).toEqual({ toggle_probe: '1' })
    await vi.waitFor(() => expect(db.globalChatVariables.toggle_probe).toBe('1'))
    await vi.waitFor(() => expect(save().disabled).toBe(true))
    disposeToggleObserver()
    disposeToggleObserver = undefined

    db.togglePresets = [{ name: 'Synthetic off', values: { toggle_probe: '0' }, promptPresetName: db.botPresets[db.botPresetsId]?.name }]
    const applyPreset = async () => {
        const presetsButton = await vi.waitFor(() => {
            const button = target.querySelector<HTMLButtonElement>(`button[title="${language.togglePresets}"]`)!
            expect(button.disabled).toBe(false)
            return button
        })
        presetsButton.click()
        await current.svelte.tick()
        target.querySelector<HTMLButtonElement>(`[role="dialog"] button[title="${language.apply}"]`)!.click()
        await vi.waitFor(() => expect(get(current.stores.alertStore).type).toBe('ask'))
        current.stores.alertStore.set({ type: 'none', msg: 'yes' })
        await vi.waitFor(() => expect(target.querySelector('[role="dialog"]')).toBeNull())
    }
    await applyPreset()
    expect(save().disabled).toBe(false)
    expect(db.globalChatVariables.toggle_probe).toBe('1')
    await current.runtime.flushPendingData('sidebar-preset-draft')
    expect((await savedChat())?.savedToggleValues).toEqual({ toggle_probe: '1' })
    save().click()
    await finishedEdit('chat-binding')
    expect((await savedChat())?.savedToggleValues).toEqual({ toggle_probe: '0' })
    await vi.waitFor(() => expect(db.globalChatVariables.toggle_probe).toBe('0'))
    await vi.waitFor(() => expect(save().disabled).toBe(true))

    await toggleSwitch(language.localToggles)
    await finishedEdit('local-toggle-mode')
    await toggleSwitch('Probe toggle')
    await finishedEdit('toggle-value')
    await toggleSwitch(language.localToggles)
    await finishedEdit('local-toggle-mode')
    await toggleSwitch('Probe toggle')
    await current.svelte.tick()
    expect(selectedChat().GLGlobalVariables?.toggle_probe).toBe('1')
    expect(save().disabled).toBe(false)
    save().click()
    await finishedEdit('chat-binding')
    expect((await savedChat())?.GLGlobalVariables?.toggle_probe).toBeUndefined()
    await vi.waitFor(() => expect(save().disabled).toBe(true))

    // Applying a preset replaces a local override the same way.
    await toggleSwitch(language.localToggles)
    await finishedEdit('local-toggle-mode')
    await toggleSwitch('Probe toggle')
    await finishedEdit('toggle-value')
    await toggleSwitch(language.localToggles)
    await finishedEdit('local-toggle-mode')
    expect(selectedChat().GLGlobalVariables?.toggle_probe).toBe('1')
    await applyPreset()
    expect(save().disabled).toBe(false)
    expect(selectedChat().GLGlobalVariables?.toggle_probe).toBe('1')
    save().click()
    await finishedEdit('chat-binding')
    expect((await savedChat())?.GLGlobalVariables?.toggle_probe).toBeUndefined()
    expect((await savedChat())?.savedToggleValues).toEqual({ toggle_probe: '0' })
    await vi.waitFor(() => expect(save().disabled).toBe(true))

    // The memory switch stores the character's own record without reading the conversation.
    const fullReadsBeforeMemory = [...current.fullReads]
    await toggleSwitch(language.ToggleHypaMemory)
    await finishedEdit('character-memory')
    expect(current.selected().supaMemory).toBe(true)
    await current.runtime.flushPendingData('sidebar-memory-toggle')
    expect((await current.raw.readCharacter(interactionCharacterId))?.value.supaMemory).toBe(true)
    await toggleSwitch(language.ToggleHypaMemory)
    await finishedEdit('character-memory')
    expect(current.selected().supaMemory).toBe(false)
    await current.runtime.flushPendingData('sidebar-memory-toggle-off')
    expect((await current.raw.readCharacter(interactionCharacterId))?.value.supaMemory).toBe(false)
    expect(current.fullReads).toEqual(fullReadsBeforeMemory)
    expect(current.runtime.getSelectedConversationMode()).toBe(mode)

    // The module menu opened from the chat list stores each scope without a complete conversation.
    db.moduleFolders = [{ id: 'tools', name: 'Tools' }]
    db.modules = [
        { id: 'synthetic-module-a', name: 'Synthetic module A', description: '', folderId: 'tools' },
        { id: 'synthetic-module-b', name: 'Synthetic module B', description: '', folderId: 'tools' },
    ]
    expect(selectedChat().modules).toBeUndefined()
    const fullReadsBeforeModules = [...current.fullReads]
    target.querySelector<HTMLButtonElement>('[data-module-scope-open]')!.click()
    const scopeButton = (moduleId: string, scope: string) => vi.waitFor(() => {
        const button = target.querySelector<HTMLButtonElement>(`[role="dialog"] [data-module-scope-row="${moduleId}"] [data-module-scope="${scope}"]`)
        expect(button?.disabled).toBe(false)
        return button!
    })
    const chatA = await scopeButton('synthetic-module-a', 'chat')
    // Two quick taps before either is stored keep both modules.
    chatA.click()
    ;(await scopeButton('synthetic-module-b', 'chat')).click()
    await finishedEdit('module-scope')
    await finishedEdit('module-scope')
    expect(selectedChat().modules).toEqual(['synthetic-module-a', 'synthetic-module-b'])
    expect((await savedChat())?.modules).toEqual(['synthetic-module-a', 'synthetic-module-b'])
    // Turning a scope off and on again before the first edit is stored keeps the last choice.
    const chatB = await scopeButton('synthetic-module-b', 'chat')
    chatB.click()
    chatB.click()
    await current.svelte.tick()
    expect(chatB.getAttribute('aria-pressed')).toBe('true')
    await finishedEdit('module-scope')
    await finishedEdit('module-scope')
    expect((await savedChat())?.modules).toEqual(['synthetic-module-a', 'synthetic-module-b'])
    // Opening the menu and every scope read no messages.
    const batch = target.querySelector<HTMLButtonElement>(`button[aria-label="Tools ${language.risuNest.moduleCatalog.batch}"]`)!
    batch.click()
    await current.svelte.tick()
    const group = target.querySelector(`[aria-label="Tools ${language.risuNest.moduleScope.chat}"]`)!
    const buttonNamed = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].find(button => button.textContent.trim() === text)!
    const disable = buttonNamed(group, language.risuNest.moduleCatalog.disable)
    expect(disable.disabled).toBe(false)
    disable.click()
    await finishedEdit('module-scope')
    await current.svelte.tick()
    expect((await savedChat())?.modules).toEqual([])
    buttonNamed(target, language.risuNest.moduleCatalog.undo).click()
    await finishedEdit('module-scope')
    expect((await savedChat())?.modules).toEqual(['synthetic-module-a', 'synthetic-module-b'])
    expect(current.fullReads).toEqual(fullReadsBeforeModules)
    ;(await scopeButton('synthetic-module-a', 'character')).click()
    await finishedEdit('module-scope')
    expect(current.fullReads).toEqual(fullReadsBeforeModules)
    ;(await scopeButton('synthetic-module-b', 'global')).click()
    await finishedEdit('module-scope')
    await current.svelte.tick()
    expect(chatA.getAttribute('aria-pressed')).toBe('true')
    expect((await scopeButton('synthetic-module-a', 'global')).getAttribute('aria-pressed')).toBe('false')
    chatA.click()
    await finishedEdit('module-scope')
    expect((await savedChat())?.modules).toEqual(['synthetic-module-b'])
    expect((await current.raw.readCharacter(interactionCharacterId))?.value.modules).toEqual(['synthetic-module-a'])
    expect(db.enabledModules).toEqual(['synthetic-module-b'])
    expect(current.fullReads).toEqual(fullReadsBeforeModules)
    target.querySelector<HTMLButtonElement>(`[role="dialog"] button[aria-label="${language.close}"]`)!.click()
    await vi.waitFor(() => expect(target.querySelector('[role="dialog"]')).toBeNull())

    // Later edits of the same chat still save.
    expect(await current.characters.editSelectedChatList(interactionCharacterId, 'after-sidebar-toggles', (owner) => {
        owner.chats[owner.chatPage].name = 'Renamed after toggles'
        return null
    })).toBe(true)
    expect((await savedChat())?.name).toBe('Renamed after toggles')
}, 60_000)

it('applies delayed folder color and deletion by identity after persisted folder order changes', async () => {
    const current = await mountSurface('desktop')
    await waitForLatest()
    folder('folder-a').querySelectorAll<HTMLElement>('[role="button"]')[0].click()
    await vi.waitFor(() => expect(get(current.stores.alertStore).type).toBe('select'))
    current.stores.alertStore.set({ type: 'none', msg: '0' })
    await vi.waitFor(() => expect(get(current.stores.alertStore).type).toBe('select'))
    expect(await current.characters.editSelectedChatList(interactionCharacterId, 'synthetic-color-dialog-reorder', (owner) => {
        owner.chatFolders = [owner.chatFolders![1], owner.chatFolders![0]]
        return null
    })).toBe(true)
    current.stores.alertStore.set({ type: 'none', msg: '1' })
    await finishedEdit('edit-chat-folder')
    expect(current.selected().chatFolders!.find((item) => item.id === 'folder-a')?.color).toBe('green')
    expect(current.selected().chatFolders!.find((item) => item.id === 'folder-b')?.color).not.toBe('green')
    await current.runtime.flushPendingData('mounted-folder-color')
    expect((await current.raw.readCharacter(interactionCharacterId))?.value.chatFolders?.find((item) => item.id === 'folder-a')?.color).toBe('green')

    folder('folder-a').querySelectorAll<HTMLElement>('[role="button"]')[2].click()
    await vi.waitFor(() => expect(get(current.stores.alertStore).type).toBe('ask'))
    expect(await current.characters.editSelectedChatList(interactionCharacterId, 'synthetic-concurrent-folder-order', (owner) => {
        owner.chatFolders = [owner.chatFolders![1], owner.chatFolders![0]]
        return null
    })).toBe(true)
    current.stores.alertStore.set({ type: 'none', msg: 'yes' })
    await finishedEdit('remove-chat-folder')
    expect(current.selected().chatFolders!.map((item) => item.id)).toEqual(['folder-b'])
    await current.runtime.flushPendingData('mounted-folder-delete')
    expect(current.selected().chats[0].folderId).toBeNull()
    expect((await current.raw.readCharacter(interactionCharacterId))?.value.chatFolders?.map((item) => item.id)).toEqual(['folder-b'])
    expect((await current.raw.readConversationMetadata(interactionCharacterId, interactionConversationId))?.value.conversation.folderId).toBeNull()
    expect(current.completeLeases).not.toHaveBeenCalled()
    expect(current.fullReads).toEqual([])
}, 60_000)

/** The real message rows of a short chat whose store revision the test moves. */
async function mountMovingChat(withoutId?: number) {
    const messages = (prefix: string, length: number): Message[] => Array.from({ length }, (_, index) => ({
        role: index % 2 ? 'char' : 'user', data: `${prefix} ${index}`, ...(index !== withoutId && { chatId: `${prefix}-${index}` }),
    }))
    const { runtime, raw } = await mountSurface('bookmark', {
        realChat: true, messages: messages('open', 10), sibling: messages('other', 2),
        root: { risunestChatEditPopup: false, askRemoval: false },
    })
    const store = runtime.store
    const rowAt = (index: number) => target.querySelector(`.default-chat-screen [data-chat-index="${index}"]`)?.closest('[data-chat-render-key]')
    const row = () => target.querySelector('.default-chat-screen [data-chat-id="open-5"]')?.closest('[data-chat-render-key]')
    await vi.waitFor(() => expect(rowAt(2)?.querySelector('.button-icon-edit') && rowAt(5)?.querySelector('.button-icon-edit')).toBeTruthy(), { timeout: 5000 })
    const add = async (conversationId: string, beforeCommit?: () => Promise<void>) => {
        await beforeCommit?.()
        const { revision } = await raw.readRoot()
        return raw.commit({ expectedRevision: revision, conversations: [{
            type: 'replace-range', characterId: interactionCharacterId, conversationId, start: 0, deleteCount: 0,
            messages: [{ role: 'user', data: 'added', chatId: crypto.randomUUID() }],
        }] })
    }
    return {
        runtime, store, row, rowAt, messages: messages('open', 10),
        storageOnlyWrite: (beforeCommit?: () => Promise<void>) =>
            runtime.runStorageOnlyMutation(async () => (await add(interactionSiblingId, beforeCommit)).revision),
        async receive(conversationId: string, beforeCommit?: () => Promise<void>) {
            const key = JSON.stringify(['messages', interactionCharacterId, conversationId])
            store.lwwStageReceive = store.lwwFinishReceive = async () => undefined
            store.lwwApplyReceive = async () => ({ ...await add(conversationId, beforeCommit), affectedKeys: [key], heldKeys: [], deferredKeys: [] })
            await runtime.applyLwwReceive({
                bindingAuthority: 'remote', requestId: crypto.randomUUID(), progress: { kind: 'server', cursor: '1' }, admittedTimeUpperMs: '100',
                changes: [{ key, stamp: { physicalMs: '1', logical: '0', writerId: 'remote' }, value: { kind: 'deleted' } }],
            })
        },
        // A row also leaves the screen while its list is rebuilt, so only the stored messages tell that an action has ended.
        storesMessages: (expected: string[]) => vi.waitFor(async () => {
            await runtime.flushPendingData('message-action')
            const { value } = (await raw.readConversation(interactionCharacterId, interactionConversationId))!
            expect(value.message.map((message) => message.data)).toEqual(expected)
        }, { timeout: 5000 }),
    }
}

it('draws a row of a whole chat again when a command gives its place to another message, and only then', async () => {
    const translations: string[] = []
    vi.doMock('src/ts/translator/translator', async (original) => ({
        ...await original<typeof import('src/ts/translator/translator')>(),
        translateHTML: async (html: string) => {
            translations.push(html.replace(/<[^>]*>/g, '').trim())
            return html
        },
    }))
    const { runtime, rowAt, storesMessages, messages } = await mountMovingChat()
    const { processMultiCommand } = await import('src/ts/process/command')
    const { DBState } = await import('src/ts/stores.svelte')
    const { getActiveConversationSession } = await import('src/ts/storage/persistentDataRuntime.svelte')
    const texts = messages.map((message) => message.data)
    const buttons = (stored: readonly string[]) => stored.map((_, index) => rowAt(index)?.querySelector('.button-icon-edit'))
    const settled = async (stored: readonly string[]) => {
        await vi.waitFor(() => expect(stored.map((_, index) => rowAt(index)?.querySelector('.chattext')?.textContent?.trim())).toEqual(stored), { timeout: 5000 })
        expect(rowAt(stored.length)).toBeUndefined()
        return buttons(stored)
    }
    Object.assign(DBState.db, { translator: 'ko', translatorType: 'llm' })
    const windowed = await settled(texts)
    const lease = await runtime.acquireCompleteConversation('synthetic-command')
    releaseComplete = () => lease.release()
    // The rows are drawn once more when the whole chat arrives.
    await vi.waitFor(() => expect(buttons(texts).filter((button) => !button || windowed.includes(button))).toEqual([]), { timeout: 5000 })
    const before = await settled(texts)
    // Places that still hold a message after the command.
    for (const index of [0, 6, 7]) rowAt(index)!.querySelector<HTMLElement>('.button-icon-translate')!.click()
    await vi.waitFor(() => {
        expect(new Set(translations)).toEqual(new Set(['open 0', 'open 6', 'open 7']))
        expect(target.querySelector('.default-chat-screen .translating')).toBeNull()
    }, { timeout: 5000 })

    // The same messages, written again under other IDs.
    getActiveConversationSession()!.transaction((transaction) => transaction.replaceTail(transaction.positionAt(0),
        messages.map((message, index) => ({ ...message, chatId: `again-${index}` }))))
    await vi.waitFor(() => expect(target.querySelectorAll('.default-chat-screen [data-chat-id^="again-"]')).toHaveLength(10), { timeout: 5000 })
    expect((await settled(texts)).map((button) => before.indexOf(button))).toEqual(texts.map((_, index) => index))

    // The command keeps the last eight messages, and each takes the place of one with the same role.
    await processMultiCommand('/del 8')
    await storesMessages(texts.slice(2))
    const after = await settled(texts.slice(2))

    expect(after.map((button) => before.indexOf(button))).toEqual(after.map(() => -1))
    expect(target.querySelector('.default-chat-screen .button-icon-translate.text-blue-400')).toBeNull()
    // A message that nobody translated would be a paid request.
    expect(new Set(translations)).toEqual(new Set(['open 0', 'open 6', 'open 7']))
}, 60_000)

it('deletes the pressed message when a received message is added above it', async () => {
    const { row, receive, messages, storesMessages } = await mountMovingChat()

    const receiving = receive(interactionConversationId)
    row()!.querySelector<HTMLButtonElement>('.button-icon-remove')!.click()
    await receiving

    await storesMessages(['added', ...messages.map((message) => message.data).filter((data) => data !== 'open 5')])
    await vi.waitFor(() => expect(row()).toBeUndefined())
}, 60_000)

it.each([['with an ID', undefined], ['without an ID', 5]] as const)('stores the text of an open editor of a message %s after another message was deleted', async (_case, withoutId) => {
    const { rowAt, messages, storesMessages } = await mountMovingChat(withoutId)
    const editor = (index: number) => rowAt(index)?.querySelector<HTMLTextAreaElement>('.message-edit-area') ?? null
    rowAt(5)!.querySelector<HTMLButtonElement>('.button-icon-edit')!.click()
    await vi.waitFor(() => expect(editor(5)).not.toBeNull())
    editor(5)!.value = 'typed text'
    editor(5)!.dispatchEvent(new Event('input', { bubbles: true }))

    rowAt(2)!.querySelector<HTMLButtonElement>('.button-icon-remove')!.click()
    const texts = messages.map((message) => message.data).filter((data) => data !== 'open 2')
    await storesMessages(texts)
    await vi.waitFor(() => expect(editor(4)?.value).toBe('typed text'))
    rowAt(4)!.querySelector<HTMLButtonElement>('.button-icon-edit')!.click()

    await storesMessages(texts.map((data) => data === 'open 5' ? 'typed text' : data))
}, 60_000)

it.each(['another chat opens', 'its character closes'] as const)('keeps the place in a chat that is pressed again while %s, also once the whole chat is loaded', async (leaving) => {
    const current = await mountSurface('bookmark', { sibling: [{ role: 'user', data: 'Synthetic sibling row', chatId: 'sibling-0' }] })
    const { changeChatTo } = await import('src/ts/globalApi.svelte')
    const { clearCharacterSelection } = await import('../workingSetNavigation')
    await waitForLatest()
    current.stores.bookmarkListOpen.set(true)
    const navigationButton = () => target.querySelector<HTMLButtonElement>('[data-interaction-bookmarks] [role="button"] button[title]')
    await vi.waitFor(() => expect(navigationButton()).not.toBeNull())
    navigationButton()!.click()
    await vi.waitFor(() => expect(chatRow(123)?.getAttribute('data-message')).toBe('Synthetic interaction row 123'), { timeout: 5000 })
    await vi.waitFor(() => expect(chatRow(4990)).toBeNull())

    const older = leaving === 'another chat opens' ? changeChatTo(interactionSiblingId) : clearCharacterSelection()
    expect(await changeChatTo(interactionConversationId)).toBe(true)
    expect(await older).toBe(false)
    expect(chatRow(123)).not.toBeNull()

    const source = current.runtime.getActiveConversationViewportSource()
    const lease = await current.runtime.acquireCompleteConversation('synthetic-panel')
    releaseComplete = () => lease.release()
    expect(current.runtime.getActiveConversationViewportSource()).not.toBe(source)
    await current.svelte.tick()
    expect(chatRow(123)).not.toBeNull()
    expect(chatRow(4990)).toBeNull()
}, 60_000)

it.each([
    ['with an ID', 'as it is'], ['with an ID', 'after the whole chat was loaded'], ['with an ID', 'after the screen was left and shown again'],
    ['without an ID', 'as it is'], ['without an ID', 'after the whole chat was loaded'], ['without an ID', 'after the screen was left and shown again'],
] as const)('stores the text of an open editor of a message %s once its chat was pressed again while another chat opened, %s', async (id, saved) => {
    const { runtime, rowAt, messages, storesMessages } = await mountMovingChat(id === 'without an ID' ? 5 : undefined)
    const { changeChatTo } = await import('src/ts/globalApi.svelte')
    const preparations = vi.spyOn(runtime, 'captureWindowedMessageMutation')
    const editor = () => rowAt(5)?.querySelector<HTMLTextAreaElement>('.message-edit-area') ?? null
    rowAt(5)!.querySelector<HTMLButtonElement>('.button-icon-edit')!.click()
    await vi.waitFor(() => expect(editor()).not.toBeNull())
    editor()!.value = 'typed text'
    editor()!.dispatchEvent(new Event('input', { bubbles: true }))
    expect(await preparations.mock.results[0].value).not.toBeNull()

    const other = changeChatTo(interactionSiblingId)
    expect(await changeChatTo(interactionConversationId)).toBe(true)
    expect(await other).toBe(false)

    if (saved === 'after the whole chat was loaded') {
        const lease = await runtime.acquireCompleteConversation('synthetic-panel')
        releaseComplete = () => lease.release()
    } else if (saved === 'after the screen was left and shown again') {
        mounted!.showChat(false)
        await vi.waitFor(() => expect(rowAt(5)).toBeUndefined())
        mounted!.showChat(true)
    }
    await vi.waitFor(() => expect(editor()?.value).toBe('typed text'), { timeout: 5000 })
    rowAt(5)!.querySelector<HTMLButtonElement>('.button-icon-edit')!.click()
    await storesMessages(messages.map((message, index) => index === 5 ? 'typed text' : message.data))
}, 60_000)

it.each([
    ['{{previous_char_chat}}', 'open 3'], ['{{lastmessage}}', 'open 9'], ['{{previouschatlog::1}}', 'open 1'],
])('closes the editor of a message saved as %s and shows what it reads', async (macro, read) => {
    const { row, rowAt, messages, storesMessages } = await mountMovingChat()
    const editor = () => row()?.querySelector<HTMLTextAreaElement>('.message-edit-area') ?? null
    const shown = () => row()?.querySelector('.chattext')?.textContent?.trim()
    row()!.querySelector<HTMLButtonElement>('.button-icon-edit')!.click()
    await vi.waitFor(() => expect(editor()).not.toBeNull())
    editor()!.value = `Read ${macro}`
    editor()!.dispatchEvent(new Event('input', { bubbles: true }))
    row()!.querySelector<HTMLButtonElement>('.button-icon-edit')!.click()

    const texts = messages.map((message, index) => index === 5 ? `Read ${macro}` : message.data)
    await storesMessages(texts)
    await vi.waitFor(() => expect(editor()).toBeNull())
    await vi.waitFor(() => expect(shown()).toBe(`Read ${read}`))

    // The row moves up before the history of its new place is prepared.
    rowAt(0)!.querySelector<HTMLButtonElement>('.button-icon-remove')!.click()
    await storesMessages(texts.slice(1))
    await vi.waitFor(() => expect(rowAt(4)).toBe(row()))
    await vi.waitFor(() => expect(shown()).toBe(`Read ${macro === '{{previouschatlog::1}}' ? 'open 2' : read}`))
}, 60_000)

it.each([
    ['a receive', 'before the next one'], ['a receive', 'during the next one'], ['a receive', 'after the next one'],
    ['a storage-only write', 'before the next one'], ['a storage-only write', 'during the next one'], ['a storage-only write', 'after the next one'],
] as const)('stores the text of a message editor opened while %s is installed and saved %s', async (change, saved) => {
    const { runtime, store, row, storageOnlyWrite, receive, messages, storesMessages } = await mountMovingChat()
    const editor = () => row()?.querySelector<HTMLTextAreaElement>('.message-edit-area') ?? null
    const editButton = () => row()?.querySelector<HTMLButtonElement>('.button-icon-edit') ?? null
    const move = (beforeCommit?: () => Promise<void>) =>
        change === 'a storage-only write' ? storageOnlyWrite(beforeCommit) : receive(interactionSiblingId, beforeCommit)

    // The editor looks its row up before the first change is installed and hears of it afterwards,
    // and the installation gives its lease back only after the editor is ready.
    const { overlay } = runtime.captureSelectedConversationAuthority()!
    const installed = deferred()
    const finish = deferred()
    // The fixture spies on this method already, and a second spy would replace the first.
    const acquire = store.acquireRevision
    let opening = false
    store.acquireRevision = async (revision) => {
        const forEditor = opening
        const newer = overlay!.revision < revision
        const lease = await acquire.call(store, revision)
        let reads = 0
        return Object.assign(Object.create(lease), {
            async readConversationWindow(query: Parameters<typeof lease.readConversationWindow>[0]) {
                const window = await lease.readConversationWindow(query)
                if (forEditor && ++reads === 2) await installed.promise
                return window
            },
            async release() {
                if (newer && overlay!.revision === revision) {
                    installed.resolve()
                    await finish.promise
                }
                return lease.release()
            },
        })
    }
    const preparations = vi.spyOn(runtime, 'captureWindowedMessageMutation')
    opening = true
    editButton()!.click()
    opening = false
    const moving = move()
    await preparations.mock.results[0].value.catch(() => null)
    finish.resolve()
    await moving
    store.acquireRevision = acquire

    await vi.waitFor(() => expect(editor()).not.toBeNull())
    editor()!.value = 'typed text'
    editor()!.dispatchEvent(new Event('input', { bubbles: true }))
    const save = async () => {
        editButton()!.click()
        await vi.waitFor(() => expect(editor()).toBeNull())
    }
    if (saved === 'before the next one') await save()
    await move(saved === 'during the next one' ? save : undefined)
    if (saved === 'after the next one') {
        await vi.waitFor(() => expect(editor()?.value).toBe('typed text'))
        await save()
    }

    await storesMessages(messages.map((message, index) => index === 5 ? 'typed text' : message.data))
    await vi.waitFor(() => expect(row()?.querySelector('.chattext')?.textContent?.trim()).toBe('typed text'))
}, 60_000)
