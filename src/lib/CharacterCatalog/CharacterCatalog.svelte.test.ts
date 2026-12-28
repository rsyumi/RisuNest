import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { language } from 'src/lang'
import type { folder } from 'src/ts/storage/database.svelte'
import { DBState, MobileSearch } from 'src/ts/stores.svelte'
import { readRepresentativeImagePriority } from 'src/ts/ui/representativeImagePriority'
import { catalogView, hideCatalogToast } from 'src/ts/gui/characterCatalogActions.svelte'
import { alertActionConfirm, alertCheckboxConfirm, alertError } from 'src/ts/alert'
import { closeFolderManager, deleteFolderFromManager, folderManager, saveFolderManager } from 'src/ts/gui/folderManager.svelte'
import { importCharacter } from 'src/ts/characterCards'
import { changeChar, deleteConfirmedCharacters, getCharImage, removeConfirmedCharacter } from 'src/ts/characters'
import { getCatalogConversationCount } from 'src/ts/storage/workingSetCatalog'
import { archiveCharactersWithConfirmation, restoreArchivedCharacters } from 'src/ts/storage/characterArchive'
import CharacterCatalog from './CharacterCatalog.svelte'

vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    const DBState = $state({ db: { characters: [], characterOrder: [] } as never })
    return { DBState, MobileSearch: writable('') }
})
// The screen reaches these only through the calls below; importing them would start the app's store effects.
vi.mock('src/ts/characterCards', () => ({ importCharacter: vi.fn() }) satisfies Partial<typeof import('src/ts/characterCards')>)
vi.mock('src/ts/characters', () => ({
    addCharacter: vi.fn(),
    changeChar: vi.fn(async () => true),
    getCharImage: vi.fn(async () => ''),
    // These stand in for the persisted removals with the same sidebar order changes: a trash callback takes
    // the slot-aware path, no callback only drops the ID, and a permanent removal drops the characters.
    deleteConfirmedCharacters: vi.fn(async (ids: string[]) => {
        const { removeCharacterIdFromOrder } = await import('src/ts/storage/characterOrderMutation')
        const db = DBState.db
        const before = db.characters.length
        for (const id of ids) removeCharacterIdFromOrder(db as never, id)
        db.characters = db.characters.filter(entry => !ids.includes(entry.chaId))
        return before - db.characters.length
    }),
    removeConfirmedCharacter: vi.fn(async (id: string, _type: string, onTrash?: (from: unknown) => void) => {
        const { removeCharacterIdFromOrder, trashCharacterFromOrder } = await import('src/ts/storage/characterOrderMutation')
        const db = DBState.db
        const character = db.characters.find(entry => entry.chaId === id)
        if (!character) return 'missing' as const
        let from: unknown
        if (onTrash) {
            if (character.trashTime !== undefined) return 'missing' as const
            from = trashCharacterFromOrder(db as never, id, db.characters)
            if (!from) return 'missing' as const
        } else removeCharacterIdFromOrder(db as never, id)
        character.trashTime = Date.now()
        if (from) onTrash?.(from)
        return 'removed' as const
    }),
}) satisfies Partial<typeof import('src/ts/characters')>)
vi.mock('src/ts/storage/persistentDataRuntime.svelte', () => ({
    mutatePersistentCharacterDetail: vi.fn(async (id: string, _reason: string, change: (target: never) => void) => {
        const db = DBState.db
        const character = db.characters.find(entry => entry.chaId === id)
        if (!character) return false
        // The store keeps the detail of an archived character in its archive.
        if (archiveState.archived.has(id)) throw new Error(`Character ${id} is archived`)
        const before = JSON.stringify([character, db.characterOrder])
        change({ root: db, character } as never)
        return JSON.stringify([character, db.characterOrder]) !== before
    }),
}) satisfies Partial<typeof import('src/ts/storage/persistentDataRuntime.svelte')>)
vi.mock('src/ts/globalApi.svelte', () => ({ checkCharOrder: () => DBState.db, getFileSrc: async () => '' }) satisfies Partial<typeof import('src/ts/globalApi.svelte')>)
vi.mock('src/ts/process/index.svelte', async () => {
    const { writable } = await import('svelte/store')
    return { doingChat: writable(false) }
})
vi.mock('src/ts/alert', () => ({
    alertCheckboxConfirm: vi.fn(async () => ({ confirmed: true, checked: true })),
    alertActionConfirm: vi.fn(async () => false),
    alertError: vi.fn(),
    alertToast: vi.fn(),
}) satisfies Partial<typeof import('src/ts/alert')>)
vi.mock('src/ts/util', () => ({ getCharacterIndexObject: () => ({}) }) satisfies Partial<typeof import('src/ts/util')>)
vi.mock('src/ts/storage/workingSetCatalog', () => ({
    getCatalogConversationCount: vi.fn((character: { chats: unknown[] }) => character.chats.length),
}) satisfies Partial<typeof import('src/ts/storage/workingSetCatalog')>)
const archiveState = vi.hoisted(() => ({ available: false, archived: new Set<string>() }))
vi.mock('src/ts/storage/characterArchive', () => ({
    archiveIsAvailable: () => archiveState.available,
    archivedAt: () => undefined,
    archivedConversationCount: () => 0,
    characterIsArchived: (target: { chaId: string }) => archiveState.archived.has(target.chaId),
    formatArchivedAt: () => '',
    archiveCharactersWithConfirmation: vi.fn(async () => []),
    restoreArchivedCharacters: vi.fn(async () => []),
}) satisfies Partial<typeof import('src/ts/storage/characterArchive')>)
vi.mock('src/ts/ui/modalNavigation', () => ({
    modalNavigation: () => ({ update() {}, destroy() {} }),
    backNavigationLayer: () => ({ update() {}, destroy() {} }),
}) satisfies Partial<typeof import('src/ts/ui/modalNavigation')>)

class TestIntersectionObserver {
    static instances: TestIntersectionObserver[] = []
    readonly observed = new Set<Element>()

    constructor(private readonly callback: IntersectionObserverCallback) {
        TestIntersectionObserver.instances.push(this)
    }

    observe(target: Element) { this.observed.add(target) }
    unobserve(target: Element) { this.observed.delete(target) }
    disconnect() { this.observed.clear() }

    setVisible(target: Element) {
        this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
    }
}

const strings = language.risuNest.catalog
type Character = typeof DBState.db.characters[number]
const character = (chaId: string, name: string, lastInteraction: number, extra: Partial<Character> = {}) => ({
    chaId, type: 'character', name, image: '', chats: [], chatPage: 0, lastInteraction, ...extra,
}) as unknown as Character
const folderOf = (id: string, name: string, data: string[]): folder => ({ id, name, data, color: 'blue' })

let mounted: ReturnType<typeof mount> | null = null
const endGrid = vi.fn()

function show(props: { compact?: boolean } = {}) {
    const target = document.createElement('div')
    document.body.append(target)
    mounted = mount(CharacterCatalog, { target, props: { endGrid, ...props } })
}
const ids = () => [...document.querySelectorAll('[data-catalog-item]')].map(element => element.getAttribute('data-catalog-id'))
const item = (id: string) => document.querySelector<HTMLElement>(`[data-catalog-item][data-catalog-id="${id}"]`)!
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent?.trim() === text)!
const tab = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.catalog-tab')].find(element => element.textContent?.startsWith(label))!
const pointer = (target: EventTarget, type: string, pointerType: string, clientX = 10, clientY = 10) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType, button: 0, clientX, clientY }))
/** The click a browser sends after a pointer press. `element.click()` stands for a keyboard activation. */
const tap = (target: EventTarget) => target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
const toast = () => document.querySelector('.catalog-toast span')?.textContent
const order = () => (DBState.db.characterOrder as (string | folder)[]).map(entry => typeof entry === 'string' ? entry : `${entry.id}[${entry.data.join(',')}]`)

afterEach(async () => {
    if (mounted) await unmount(mounted)
    mounted = null
    hideCatalogToast()
    archiveState.available = false
    archiveState.archived = new Set()
    folderManager.folderId = null
    folderManager.draft = null
    Object.assign(catalogView, { tab: 'folders', layout: 'grid', size: 'medium', sort: 'recent', openFolders: [] })
    MobileSearch.set('')
    DBState.db.characters = []
    DBState.db.characterOrder = []
    vi.clearAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    TestIntersectionObserver.instances = []
    document.body.replaceChildren()
})

describe('CharacterCatalog', () => {
    it.each([false, true])('keeps the catalog on cancellation and opens the picked character by ID (compact: %s)', async (compact) => {
        DBState.db.characters = [character('old', 'Original', 1)]
        catalogView.tab = 'all'
        MobileSearch.set('original')
        show({ compact })
        await tick()
        const pick = document.querySelector<HTMLButtonElement>(`button[aria-label="${language.importCharacter}"]`)!
        vi.mocked(importCharacter).mockResolvedValueOnce(null)
        pick.click()
        await tick()
        expect(ids()).toEqual(['old'])
        expect(endGrid).not.toHaveBeenCalled()
        expect(changeChar).not.toHaveBeenCalled()

        vi.mocked(importCharacter).mockResolvedValueOnce('new')
        pick.click()
        DBState.db.characters.push(character('new', 'Imported', 2), character('other', 'Other', 3))
        await vi.waitFor(() => expect(endGrid).toHaveBeenCalled())
        expect(changeChar).toHaveBeenCalledWith(1)
    })

    it('lists neither trash nor the playground, and sorts by last chat with name ties in image priority order', async () => {
        DBState.db.characters = [
            character('char-z', 'Zulu', 5),
            character('char-b', 'Beta', 10),
            character('§playground', 'assistant', 30),
            character('char-a', 'Alpha', 10),
            character('char-trash', 'Trash', 20, { trashTime: 1 }),
        ]
        for (const entry of DBState.db.characters) entry.image = `assets/${entry.chaId}.png`
        show()
        tab(strings.all).click()
        await tick()

        expect(ids()).toEqual(['char-a', 'char-b', 'char-z'])
        expect(tab(strings.all).textContent).toBe(`${strings.all}3`)
        expect(tab(language.trash).textContent).toBe(`${language.trash}1`)
        expect(readRepresentativeImagePriority()).toEqual({ ordered: ['assets/char-a.png', 'assets/char-b.png', 'assets/char-z.png'], visible: [] })
    })

    it('reads the conversation count only for the one character a search leaves among 10,000', async () => {
        DBState.db.characters = Array.from({ length: 10_000 }, (_, index) =>
            character(`char-${index}`, index === 9_876 ? 'Needle Character' : `Character ${index}`, index))
        catalogView.tab = 'all'
        MobileSearch.set('needle')
        show({ compact: true })
        await tick()

        expect(ids()).toEqual(['char-9876'])
        expect(getCatalogConversationCount).toHaveBeenCalledTimes(1)
        expect(getCatalogConversationCount).toHaveBeenCalledWith(DBState.db.characters[9_876])
    })

    it('shows the sidebar order and opens a folder after the row its tile is in', async () => {
        DBState.db.characters = ['a', 'b', 'c', 'd'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = ['a', folderOf('F', 'Fantasy', ['b', 'c']), 'd']
        show()
        await tick()
        expect(ids()).toEqual(['a', 'F', 'd'])

        item('F').click()
        await tick()
        expect(ids()).toEqual(['a', 'F', 'b', 'c', 'd'])
        expect(changeChar).not.toHaveBeenCalled()
    })

    it('reveals fallback pages of 48 and opens the chat of a tapped card', async () => {
        vi.stubGlobal('IntersectionObserver', undefined)
        DBState.db.characters = Array.from({ length: 100 }, (_, index) => character(`char-${index}`, `Character ${index}`, index))
        for (const entry of DBState.db.characters) entry.image = `assets/${entry.chaId}.png`
        catalogView.tab = 'all'
        show()
        await tick()

        expect(ids()).toHaveLength(48)
        expect(getCharImage).toHaveBeenCalledTimes(48)
        expect(readRepresentativeImagePriority()?.ordered).toEqual(Array.from({ length: 48 }, (_, index) => `assets/char-${99 - index}.png`))
        document.querySelector<HTMLButtonElement>('[data-load-more-sentinel] button')!.click()
        await tick()

        expect(ids()).toHaveLength(96)
        expect(ids()[95]).toBe('char-4')
        expect(getCharImage).toHaveBeenCalledTimes(96)
        item('char-99').click()
        await vi.waitFor(() => expect(endGrid).toHaveBeenCalled())
        expect(changeChar).toHaveBeenCalledWith(99)
    })

    it('reveals the next page when the sentinel comes into view', async () => {
        vi.stubGlobal('IntersectionObserver', TestIntersectionObserver)
        DBState.db.characters = Array.from({ length: 100 }, (_, index) => character(`char-${index}`, `Character ${index}`, index))
        catalogView.tab = 'all'
        show()
        await tick()

        const sentinel = document.querySelector('[data-load-more-sentinel]')!
        expect(ids()).toHaveLength(48)
        expect(sentinel.querySelector('button')).toBeNull()
        TestIntersectionObserver.instances.find(observer => observer.observed.has(sentinel))!.setVisible(sentinel)
        await tick()
        expect(ids()).toHaveLength(96)
    })

    it('selects a character held without moving, opens the folder menu for a held folder, and opens a tapped chat', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        DBState.db.characters = ['a', 'b'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = ['a', folderOf('F', 'Fantasy', ['b'])]
        show()
        await tick()

        pointer(item('a'), 'pointerdown', 'touch')
        vi.advanceTimersByTime(400)
        pointer(window, 'pointerup', 'touch')
        tap(item('a'))
        await tick()
        expect(changeChar).not.toHaveBeenCalled()
        expect(document.querySelector('.catalog-ttl')?.textContent).toBe(strings.selected.replace('{0}', '1'))
        expect(item('a').querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true')
        document.querySelector<HTMLButtonElement>(`[aria-label="${strings.endSelection}"]`)!.click()
        await tick()

        pointer(item('F'), 'pointerdown', 'touch')
        vi.advanceTimersByTime(400)
        pointer(window, 'pointerup', 'touch')
        tap(item('F'))
        await tick()
        expect([...document.querySelectorAll('[role="menuitem"]')].map(element => element.textContent?.trim()))
            .toEqual([language.risuNest.folderManager.dialog, strings.expand, strings.selectInside])
        expect(ids()).toEqual(['a', 'F'])
        document.querySelector<HTMLElement>('.catalog-scrim')!.click()
        await tick()

        pointer(item('a'), 'pointerdown', 'touch')
        vi.advanceTimersByTime(100)
        pointer(window, 'pointerup', 'touch')
        item('a').click()
        await tick()
        expect(changeChar).toHaveBeenCalledWith(0)
    })

    it('lists each character and folder once when the order repeats them, and moves within the repaired order', async () => {
        DBState.db.characters = ['a', 'b', 'c', 'd'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = ['a', folderOf('F', 'First', ['b', 'b']), folderOf('F', 'Second', ['c']), 'a', 'd']
        catalogView.openFolders = ['F']
        show()
        await tick()
        expect(ids().sort()).toEqual(['F', 'F-2', 'a', 'b', 'd'])

        document.querySelector<HTMLButtonElement>(`[aria-label="${language.select}"]`)!.click()
        await tick()
        item('d').querySelector<HTMLButtonElement>('[role="checkbox"]')!.click()
        await tick()
        button(strings.moveToFolder).click()
        await tick()
        ;[...document.querySelectorAll<HTMLButtonElement>('.catalog-opt')].find(option => option.textContent?.includes('Second'))!.click()
        await tick()
        expect(order()).toEqual(['a', 'F[b]', 'F-2[c,d]'])
    })

    it('keeps the selection when moving it to the trash is cancelled', async () => {
        vi.mocked(alertCheckboxConfirm).mockResolvedValueOnce({ confirmed: false, checked: false })
        DBState.db.characters = ['a', 'b'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = ['a', 'b']
        show()
        await tick()
        document.querySelector<HTMLButtonElement>(`[aria-label="${language.select}"]`)!.click()
        await tick()
        item('a').querySelector<HTMLButtonElement>('[role="checkbox"]')!.click()
        await tick()
        const selection = () => document.querySelector('.catalog-ttl')?.textContent

        button(language.remove).click()
        await vi.waitFor(() => expect(alertCheckboxConfirm).toHaveBeenCalledOnce())
        await new Promise(resolve => setTimeout(resolve))
        expect(selection()).toBe(strings.selected.replace('{0}', '1'))

        button(language.remove).click()
        await vi.waitFor(() => expect(selection()).toBeUndefined())
        expect(order()).toEqual(['b'])
    })

    it('moves selected characters into a folder from the move sheet and undoes it', async () => {
        DBState.db.characters = ['a', 'b', 'c'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = ['a', folderOf('F', 'Fantasy', ['b']), 'c']
        show()
        await tick()

        document.querySelector<HTMLButtonElement>(`[aria-label="${language.select}"]`)!.click()
        await tick()
        item('c').querySelector<HTMLButtonElement>('[role="checkbox"]')!.click()
        item('a').querySelector<HTMLButtonElement>('[role="checkbox"]')!.click()
        await tick()
        button(strings.moveToFolder).click()
        await tick()
        const options = [...document.querySelectorAll<HTMLButtonElement>('.catalog-opt')]
        options.find(option => option.textContent?.includes('Fantasy'))!.click()
        await tick()

        expect(order()).toEqual(['F[b,a,c]'])
        expect(document.querySelector('.catalog-toast span')?.textContent).toBe(strings.movedInto.replace('{0}', 'Fantasy'))
        expect(document.querySelector('.catalog-ttl')).toBeNull()
        button(strings.undo).click()
        await tick()
        expect(order()).toEqual(['a', 'F[b]', 'c'])
        expect(document.querySelector('.catalog-toast span')?.textContent).toBe(strings.undone)
    })

    it('moves a folder\'s characters to the trash with one confirmation, and undo brings the folder back', async () => {
        DBState.db.characters = ['a', 'b', 'c', 'd'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = ['a', folderOf('F', 'Fantasy', ['b', 'c']), 'd']
        show()
        await tick()

        item('F').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        await tick()
        button(strings.selectInside).click()
        await tick()
        button(language.remove).click()
        await vi.waitFor(() => expect(document.querySelector('.catalog-toast span')?.textContent).toBe(strings.trashed.replace('{0}', '2')))

        expect(alertCheckboxConfirm).toHaveBeenCalledTimes(1)
        expect(alertCheckboxConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: strings.trashManyTitle.replace('{0}', '2') }))
        expect(order()).toEqual(['a', 'd'])
        expect(tab(language.trash).textContent).toBe(`${language.trash}2`)

        button(strings.undo).click()
        await vi.waitFor(() => expect(document.querySelector('.catalog-toast span')?.textContent).toBe(strings.undone))
        expect(order()).toEqual(['a', 'F[b,c]', 'd'])
        expect(DBState.db.characters.filter(entry => entry.trashTime !== undefined)).toEqual([])
    })

    it('reports what was trashed before a failure, without an undo that would revert an order change made meanwhile', async () => {
        const trashOne = vi.mocked(removeConfirmedCharacter).getMockImplementation()!
        vi.mocked(removeConfirmedCharacter)
            .mockImplementationOnce(async (...args) => {
                const outcome = await trashOne(...args)
                DBState.db.characterOrder = ['b', 'd', 'c']
                return outcome
            })
            .mockRejectedValueOnce(new Error('synthetic save failure'))
        DBState.db.characters = ['a', 'b', 'c', 'd'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = ['a', 'b', 'c', 'd']
        show()
        await tick()
        document.querySelector<HTMLButtonElement>(`[aria-label="${language.select}"]`)!.click()
        await tick()
        item('a').querySelector<HTMLButtonElement>('[role="checkbox"]')!.click()
        item('b').querySelector<HTMLButtonElement>('[role="checkbox"]')!.click()
        await tick()
        button(language.remove).click()

        await vi.waitFor(() => expect(toast()).toBe(strings.trashed.replace('{0}', '1')))
        expect(alertError).toHaveBeenCalledOnce()
        expect(order()).toEqual(['b', 'd', 'c'])
        expect(button(strings.undo)).toBeUndefined()
    })

    it('drags every selected character into a folder tile once the centre arms, with undo until the order changes elsewhere', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        DBState.db.characters = ['a', 'b', 'c'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = ['a', folderOf('F', 'Fantasy', ['b']), 'c']
        show()
        await tick()
        document.querySelector<HTMLButtonElement>(`[aria-label="${language.select}"]`)!.click()
        await tick()
        item('a').querySelector<HTMLButtonElement>('[role="checkbox"]')!.click()
        // A range leaves out the characters of the closed folder between its ends.
        item('c').querySelector('[role="checkbox"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
        await tick()
        expect(document.querySelector('.catalog-ttl')?.textContent).toBe(strings.selected.replace('{0}', '2'))
        expect(document.querySelector('[data-catalog-dock]')).toBeNull()

        const tile = item('F')
        tile.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100, x: 0, y: 0, toJSON() {} }) as DOMRect
        vi.spyOn(document, 'elementFromPoint').mockReturnValue(tile)
        pointer(item('c'), 'pointerdown', 'mouse', 10, 10)
        pointer(window, 'pointermove', 'mouse', 50, 45)
        await tick()
        expect(document.querySelector('.catalog-hint')?.textContent).toBe(strings.putInto.replace('{0}', 'Fantasy'))
        expect(document.querySelector('[data-catalog-dock="into"]')).not.toBeNull()
        vi.advanceTimersByTime(150)
        pointer(window, 'pointerup', 'mouse', 50, 45)
        await tick()

        expect(order()).toEqual(['F[b,a,c]'])
        expect(toast()).toBe(strings.movedInto.replace('{0}', 'Fantasy'))
        expect(document.querySelector('.catalog-ttl')).toBeNull()
        DBState.db.characterOrder = [folderOf('F', 'Fantasy', ['a', 'b', 'c'])]
        await tick()
        expect(toast()).toBeUndefined()
    })

    it('makes a new folder from characters picked after choosing new folder', async () => {
        DBState.db.characters = ['a', 'b', 'c'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = ['b', 'a', 'c']
        show()
        await tick()

        document.querySelector<HTMLButtonElement>(`[aria-label="${strings.newFolder}"]`)!.click()
        await tick()
        expect(document.querySelector('.catalog-ttl')?.textContent).toBe(strings.pickForFolder)
        item('c').click()
        item('a').click()
        await tick()
        expect(changeChar).not.toHaveBeenCalled()
        button(strings.createWith.replace('{0}', '2')).click()
        await tick()

        // The folder takes the place of the first picked character in sidebar order and opens.
        const [first, created] = DBState.db.characterOrder as (string | folder)[]
        expect(first).toBe('b')
        expect(created).toMatchObject({ name: language.risuNest.folderManager.defaultName, data: ['a', 'c'] })
        expect(DBState.db.characterOrder).toHaveLength(2)
        expect(toast()).toBe(strings.folderCreated)
        expect(ids()).toEqual(['b', (created as folder).id, 'a', 'c'])
    })

    it('deletes a trashed character permanently after its own confirmation', async () => {
        DBState.db.characters = [character('a', 'Alpha', 0), character('t', 'Gone', 0, { trashTime: Date.now() })]
        DBState.db.characterOrder = ['a']
        catalogView.tab = 'trash'
        show()
        await tick()
        expect(ids()).toEqual(['t'])

        item('t').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        await tick()
        button(strings.deletePermanently).click()
        await vi.waitFor(() => expect(toast()).toBe(strings.deleted.replace('{0}', '1')))

        expect(alertCheckboxConfirm).toHaveBeenCalledWith(expect.objectContaining({
            title: language.removeConfirm + 'Gone',
            description: language.checkboxConfirmation.characterDeletionDescription,
        }))
        expect(DBState.db.characters.map(entry => entry.chaId)).toEqual(['a'])
        expect(document.querySelector('.catalog-toast button')).toBeNull()
    })

    it.each(['grid', 'list'] as const)('shows characters as being deleted in the %s until they are, and keeps what is selected meanwhile', async (layout) => {
        const deleteNow = vi.mocked(deleteConfirmedCharacters).getMockImplementation()!
        let commit!: () => void
        const saved = new Promise<void>(resolve => { commit = resolve })
        vi.mocked(deleteConfirmedCharacters).mockImplementationOnce(async ids => {
            await saved
            return deleteNow(ids)
        })
        DBState.db.characters = ['a', 'b', 'c'].map(id => character(id, id.toUpperCase(), 0, { trashTime: Date.now() }))
        Object.assign(catalogView, { tab: 'trash', layout })
        show()
        await tick()
        document.querySelector<HTMLButtonElement>(`[aria-label="${language.select}"]`)!.click()
        await tick()
        for (const id of ['a', 'b']) item(id).querySelector<HTMLButtonElement>('[role="checkbox"]')!.click()
        await tick()
        button(strings.deletePermanently).click()

        await vi.waitFor(() => expect(item('a').textContent).toContain(strings.removing))
        expect(item('b').textContent).toContain(strings.removing)
        expect(item('c').textContent).not.toContain(strings.removing)
        expect(document.querySelector('.catalog-ttl')?.textContent).toBe(strings.selected.replace('{0}', '0'))
        // Neither a press, the select all button nor the menu reaches a character being deleted.
        item('a').click()
        item('a').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        button(strings.selectAll).click()
        await tick()
        expect(document.querySelector('[role="menuitem"]')).toBeNull()
        expect(document.querySelector('.catalog-ttl')?.textContent).toBe(strings.selected.replace('{0}', '1'))

        commit()
        await vi.waitFor(() => expect(toast()).toBe(strings.deleted.replace('{0}', '2')))
        expect(ids()).toEqual(['c'])
        expect(item('c').querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true')
    })

    it('deletes more characters than one save takes, and reports what was deleted before a failure', async () => {
        const deleteNow = vi.mocked(deleteConfirmedCharacters).getMockImplementation()!
        vi.mocked(deleteConfirmedCharacters)
            .mockImplementationOnce(deleteNow)
            .mockRejectedValueOnce(new Error('synthetic save failure'))
        DBState.db.characters = Array.from({ length: 130 }, (_, index) => character(`char-${index}`, `Character ${index}`, 0, { trashTime: 1 }))
        catalogView.tab = 'trash'
        show()
        await tick()
        document.querySelector<HTMLButtonElement>(`[aria-label="${language.select}"]`)!.click()
        await tick()
        button(strings.selectAll).click()
        await tick()
        button(strings.deletePermanently).click()

        await vi.waitFor(() => expect(toast()).toBe(strings.deleted.replace('{0}', '128')))
        expect(alertError).toHaveBeenCalledOnce()
        await tick()
        expect(ids()).toHaveLength(2)
        expect(document.body.textContent).not.toContain(strings.removing)
    })

    it('offers undo for what the folder manager saves or deletes, and not for an order change made elsewhere while it is open', async () => {
        vi.mocked(alertActionConfirm).mockResolvedValueOnce(true)
        DBState.db.characters = ['a', 'b', 'c'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = [folderOf('F', 'Fantasy', ['a', 'b']), 'c']
        show()
        await tick()
        const manage = async () => {
            item('F').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
            await tick()
            button(language.risuNest.folderManager.dialog).click()
            await tick()
            expect(folderManager.folderId).toBe('F')
        }

        await manage()
        DBState.db.characterOrder = ['c', folderOf('F', 'Fantasy', ['a', 'b'])]
        await tick()
        closeFolderManager()
        await tick()
        expect(toast()).toBeUndefined()

        await manage()
        folderManager.draft!.name = 'Renamed'
        DBState.db.characterOrder = [folderOf('F', 'Fantasy', ['a']), 'b', 'c']
        await tick()
        await saveFolderManager()
        await tick()
        expect(toast()).toBe(strings.folderEdited)
        button(strings.undo).click()
        await tick()
        expect(DBState.db.characterOrder).toEqual([folderOf('F', 'Fantasy', ['a']), 'b', 'c'])
        DBState.db.characterOrder = ['c', folderOf('F', 'Fantasy', ['a', 'b'])]

        await manage()
        await deleteFolderFromManager()
        await tick()
        expect(order()).toEqual(['c', 'a', 'b'])
        expect(toast()).toBe(strings.folderDeleted)
        button(strings.undo).click()
        await tick()
        expect(order()).toEqual(['c', 'F[a,b]'])
    })

    it('archives from the menu with undo where archiving exists, and asks to restore an archived character instead of opening it', async () => {
        const archiveText = language.risuNest.archive
        archiveState.available = true
        archiveState.archived = new Set(['b'])
        vi.mocked(archiveCharactersWithConfirmation).mockResolvedValueOnce(['a'])
        vi.mocked(restoreArchivedCharacters).mockResolvedValue([])
        DBState.db.characters = ['a', 'b'].map(id => character(id, id.toUpperCase(), 0))
        DBState.db.characterOrder = ['a', 'b']
        show()
        await tick()
        expect(tab(archiveText.tab).textContent).toBe(`${archiveText.tab}1`)

        item('a').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        await tick()
        button(archiveText.action).click()
        await vi.waitFor(() => expect(toast()).toBe(strings.archived.replace('{0}', '1')))
        expect(archiveCharactersWithConfirmation).toHaveBeenCalledWith(['a'], true)
        vi.mocked(restoreArchivedCharacters).mockResolvedValueOnce(['a'])
        button(strings.undo).click()
        await vi.waitFor(() => expect(toast()).toBe(strings.undone))
        expect(restoreArchivedCharacters).toHaveBeenLastCalledWith(['a'], false)

        item('b').click()
        await vi.waitFor(() => expect(restoreArchivedCharacters).toHaveBeenLastCalledWith(['b'], true))
        expect(changeChar).not.toHaveBeenCalled()
    })

    // Another device trashes a character that this one holds archived.
    const trashedElsewhere = async (unrestorable?: string) => {
        archiveState.available = true
        archiveState.archived = new Set(['a', 'c'])
        vi.mocked(archiveCharactersWithConfirmation).mockImplementation(async (targets) => {
            for (const id of targets) archiveState.archived.add(id)
            return [...targets]
        })
        vi.mocked(restoreArchivedCharacters).mockImplementation(async (targets) =>
            targets.filter(id => id !== unrestorable && archiveState.archived.delete(id)))
        DBState.db.characters = ['a', 'b', 'c', 'd'].map(id => character(id, id.toUpperCase(), 0, id === 'd' ? {} : { trashTime: 5 }))
        DBState.db.characterOrder = ['d']
        show()
        tab(language.trash).click()
        await tick()
        expect(ids()).toEqual(['a', 'b', 'c'])
    }
    const trashedIds = () => DBState.db.characters.filter(entry => entry.trashTime !== undefined).map(entry => entry.chaId)

    it('recovers an archived character from the trash by restoring its archive first, and undo archives it again', async () => {
        await trashedElsewhere()
        item('a').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        await tick()
        button(strings.recover).click()
        await vi.waitFor(() => expect(toast()).toBe(strings.recovered.replace('{0}', '1')))
        expect([trashedIds(), [...archiveState.archived], order()]).toEqual([['b', 'c'], ['c'], ['d', 'a']])

        button(strings.undo).click()
        await vi.waitFor(() => expect(toast()).toBe(strings.undone))
        expect([trashedIds(), [...archiveState.archived].sort(), order()]).toEqual([['a', 'b', 'c'], ['a', 'c'], ['d']])
        expect(alertError).not.toHaveBeenCalled()
    })

    it('recovers selected characters with and without an archive, up to one whose archive cannot be restored', async () => {
        await trashedElsewhere('c')
        button(language.select).click()
        await tick()
        button(strings.selectAll).click()
        await tick()
        button(strings.recover).click()
        await vi.waitFor(() => expect(toast()).toBe(strings.recovered.replace('{0}', '2')))
        expect([trashedIds(), [...archiveState.archived], order()]).toEqual([['c'], ['c'], ['d', 'a', 'b']])
        // The restore says itself why it failed.
        expect(alertError).not.toHaveBeenCalled()
    })
})
