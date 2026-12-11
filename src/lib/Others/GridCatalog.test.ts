// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'

const storeMocks = vi.hoisted(() => {
    function store<T>(value: T) {
        return {
            subscribe(run: (value: T) => void) {
                run(value)
                return () => {}
            },
        }
    }
    return {
        DBState: { db: { characters: [] as unknown[] } },
        selectedCharID: store(-1),
        MobileSearch: store(''),
    }
})

vi.mock('src/ts/stores.svelte', () => storeMocks)
vi.mock('src/ts/alert', () => ({ alertError: vi.fn() }))
vi.mock('src/ts/util', () => ({ parseMultilangString: vi.fn() }))
vi.mock('src/ts/characters', () => ({
    addCharacter: vi.fn(),
    changeChar: vi.fn(async () => false),
    getCharImage: vi.fn(() => ''),
    removeChar: vi.fn(),
}))
vi.mock('src/ts/storage/persistentDataRuntime.svelte', () => ({ mutatePersistentCharacterDetail: vi.fn() }))
vi.mock('src/ts/storage/workingSetCatalog', () => ({
    getCatalogConversationCount: () => 0,
    isArchivedCharacter: () => false,
}))
vi.mock('src/ts/storage/characterArchive', () => ({
    archiveCharacterWithConfirmation: vi.fn(),
    archivedAt: () => undefined,
    archivedConversationCount: () => 0,
    archiveIsAvailable: () => false,
    characterIsArchived: () => false,
    formatArchivedAt: vi.fn(),
    restoreArchivedCharacterWithConfirmation: vi.fn(),
}))

import { language } from 'src/lang'
import GridCatalog from './GridCatalog.svelte'

describe('GridCatalog', () => {
    let mounted: ReturnType<typeof mount> | null = null

    afterEach(async () => {
        if (mounted) await unmount(mounted)
        mounted = null
        storeMocks.DBState.db.characters = []
        document.body.replaceChildren()
    })

    it('leaves the playground character out of the listed characters and the count', async () => {
        storeMocks.DBState.db.characters = [
            { chaId: 'char-a', type: 'character', name: 'Alpha', image: '', chats: [], chatPage: 0 },
            { chaId: '§playground', type: 'character', name: 'assistant', image: '', chats: [], chatPage: 0 },
            { chaId: 'char-trashed', type: 'character', name: 'Trashed', image: '', chats: [], chatPage: 0, trashTime: 1 },
        ]
        const target = document.createElement('div')
        document.body.append(target)

        mounted = mount(GridCatalog, { target })
        await tick()

        expect([...target.querySelectorAll('span')].map((span) => span.textContent?.trim()))
            .toContain(`1 ${language.character}`)
        expect([...target.querySelectorAll('[data-character-id]')].map(
            (row) => row.getAttribute('data-character-id'),
        )).toEqual(['char-a'])
    })
})
