import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    changeToPreset: vi.fn(),
    changeUserPersona: vi.fn(),
    character: undefined as { chaId: string } | undefined,
    database: {
        botPresets: [{ name: 'Target' }],
        enabledModules: [],
        globalChatVariables: {},
        personas: [],
        loadouts: [],
    } as Record<string, unknown>,
}))

vi.mock('./storage/database.svelte', () => ({
    changeToPreset: mocks.changeToPreset,
    getCurrentCharacter: () => mocks.character,
}))
vi.mock('./persona', () => ({ changeUserPersona: mocks.changeUserPersona }))
vi.mock('./stores.svelte', () => ({ DBState: { db: mocks.database } }))

import { applyLoadout, type Loadout } from './loadout'

describe('applyLoadout', () => {
    it('does not finish applying the loadout before preset activation completes', async () => {
        let resolve!: () => void
        mocks.changeToPreset.mockReturnValueOnce(new Promise<void>((done) => {
            resolve = done
        }))
        const loadout = {
            name: 'Fixture',
            id: 'loadout-a',
            lastUsed: 0,
            favorite: false,
            characterIds: [],
            modules: ['module-a'],
            globalVariables: { key: 'value' },
            presetName: 'Target',
            personaId: '',
        } satisfies Loadout

        const applying = applyLoadout(loadout, ['preset', 'modules', 'globalVariables'])

        expect(mocks.database.lastLoadedLoadoutName).toBeUndefined()
        resolve()
        await applying
        expect(mocks.database.lastLoadedLoadoutName).toBe('Fixture')
    })

    it('lists each character it was applied to once', async () => {
        const loadout = {
            name: 'Fixture',
            id: 'loadout-b',
            lastUsed: 0,
            favorite: false,
            characterIds: ['char-a'],
            modules: [],
            globalVariables: {},
            presetName: '',
            personaId: '',
        } satisfies Loadout

        mocks.character = undefined
        await applyLoadout(loadout, [])
        mocks.character = { chaId: 'char-a' }
        await applyLoadout(loadout, [])
        mocks.character = { chaId: 'char-b' }
        await applyLoadout(loadout, [])
        await applyLoadout(loadout, [])

        expect(loadout.characterIds).toEqual(['char-a', 'char-b'])
    })
})
