import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { language } from 'src/lang'
import type { folder } from 'src/ts/storage/database.svelte'
import { DBState, MobileSearch } from 'src/ts/stores.svelte'
import { readRepresentativeImagePriority } from 'src/ts/ui/representativeImagePriority'
import { catalogView, hideCatalogToast } from 'src/ts/gui/characterCatalogActions.svelte'
import { alertCheckboxConfirm } from 'src/ts/alert'
import { changeChar, getCharImage } from 'src/ts/characters'
import { getCatalogConversationCount } from 'src/ts/storage/workingSetCatalog'
import CharacterCatalog from './CharacterCatalog.svelte'

vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    const DBState = $state({ db: { characters: [], characterOrder: [] } as never })
    return { DBState, MobileSearch: writable('') }
})
// The screen reaches these only through the calls below; importing them would start the app's store effects.
vi.mock('src/ts/characters', () => ({
    addCharacter: vi.fn(),
    changeChar: vi.fn(async () => true),
    getCharImage: vi.fn(async () => ''),
    // Stands in for the persisted removal: the real sidebar order change, then the trash mark.
    removeConfirmedCharacter: vi.fn(async (id: string, type: string, onTrash?: (from: unknown) => void) => {
        const { trashCharacterFromOrder } = await import('src/ts/storage/characterOrderMutation')
        const db = DBState.db
        const character = db.characters.find(entry => entry.chaId === id)
        if (!character || type !== 'normal') return 'missing' as const
        const from = trashCharacterFromOrder(db as never, id, db.characters)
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
vi.mock('src/ts/storage/characterArchive', () => ({
    archiveIsAvailable: () => false,
    archivedAt: () => undefined,
    archivedConversationCount: () => 0,
    characterIsArchived: () => false,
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
const pointer = (target: EventTarget, type: string, pointerType: string) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType, button: 0, clientX: 10, clientY: 10 }))
const order = () => (DBState.db.characterOrder as (string | folder)[]).map(entry => typeof entry === 'string' ? entry : `${entry.id}[${entry.data.join(',')}]`)

afterEach(async () => {
    if (mounted) await unmount(mounted)
    mounted = null
    hideCatalogToast()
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
        item('a').click()
        await tick()
        expect(changeChar).not.toHaveBeenCalled()
        expect(document.querySelector('.catalog-ttl')?.textContent).toBe(strings.selected.replace('{0}', '1'))
        expect(item('a').querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true')
        document.querySelector<HTMLButtonElement>(`[aria-label="${strings.endSelection}"]`)!.click()
        await tick()

        pointer(item('F'), 'pointerdown', 'touch')
        vi.advanceTimersByTime(400)
        pointer(window, 'pointerup', 'touch')
        item('F').click()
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
})
