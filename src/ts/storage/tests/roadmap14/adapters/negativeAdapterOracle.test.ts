import localforage from 'localforage'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeRisuSave, RisuSaveType } from '../../../risuSave'
import { observeRisuSaveNegativeFixture } from './negativeAdapterOracle'

vi.mock('../../../database.svelte', () => ({ presetTemplate: {} }))
vi.mock('../../../../globalApi.svelte', () => ({ forageStorage: {} }))
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule({ runtime: 'web', os: 'windows' }))

describe('Roadmap 14 negative adapter oracle', () => {
    beforeEach(async () => {
        await localforage.dropInstance({ name: 'risuSaveCache' })
    })

    it('records stale block-cache completion as a current known gap', async () => {
        const cache = localforage.createInstance({ name: 'risuSaveCache' })
        await cache.setItem('risuSaveBlock_char-stale', {
            type: RisuSaveType.CHARACTER_WITH_CHAT,
            name: 'char-stale',
            data: '{"type":"character","chaId":"char-stale","name":"Stale cache character"}',
        })

        await expect(observeRisuSaveNegativeFixture('stale-block-cache', decodeRisuSave)).resolves.toEqual({
            fixtureId: 'stale-block-cache',
            status: 'known-gap',
            observed: 'missing block was completed from stale local cache',
            warning: 'Block RisuSave may complete a missing required block from stale local cache or silently skip it.',
        })
    })

    it('rejects a save whose required character block is invalid', async () => {
        await expect(observeRisuSaveNegativeFixture('invalid-required-block', decodeRisuSave)).resolves.toEqual({
            fixtureId: 'invalid-required-block',
            status: 'passing',
            observed: 'invalid required character block was rejected',
        })
    })

})
