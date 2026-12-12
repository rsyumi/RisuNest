import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
    let selected = 0
    const events: string[] = []
    return {
        alertError: vi.fn(),
        events,
        selectedCharID: {
            subscribe(run: (value: number) => void) {
                run(selected)
                return () => undefined
            },
            set(value: number) {
                selected = value
                events.push(`select:${value}`)
            },
        },
        deactivateActiveWorkingSet: vi.fn(async () => {
            events.push('deactivate')
            return true
        }),
    }
})

vi.mock('src/ts/stores.svelte', () => ({
    selectedCharID: mocks.selectedCharID,
}))
vi.mock('src/ts/alert', () => ({ alertError: mocks.alertError }))
vi.mock('src/ts/storage/persistentDataRuntime.svelte', () => ({
    deactivateActiveWorkingSet: mocks.deactivateActiveWorkingSet,
}))
vi.mock('src/ts/characters', () => ({}))
vi.mock('src/ts/util', () => ({}))

import { clearCharacterSelection } from './workingSetNavigation'

describe('working-set UI navigation', () => {
    beforeEach(() => {
        mocks.events.length = 0
        vi.clearAllMocks()
    })

    it('deactivates and flushes the working set before clearing selection', async () => {
        await expect(clearCharacterSelection()).resolves.toBe(true)

        expect(mocks.events).toEqual(['deactivate', 'select:-1'])
    })

    it('reports a persistence failure without clearing selection and permits retry', async () => {
        const error = new Error('Synthetic storage failure')
        mocks.deactivateActiveWorkingSet.mockRejectedValueOnce(error)
        await expect(clearCharacterSelection()).resolves.toBe(false)
        expect(mocks.alertError).toHaveBeenCalledExactlyOnceWith(error)
        expect(mocks.events).toEqual([])
        await expect(clearCharacterSelection()).resolves.toBe(true)
        expect(mocks.events).toEqual(['deactivate', 'select:-1'])
    })

    it('keeps selection when working-set deactivation fails', async () => {
        mocks.deactivateActiveWorkingSet.mockResolvedValueOnce(false)

        await expect(clearCharacterSelection()).resolves.toBe(false)

        expect(mocks.events).toEqual([])

        await expect(clearCharacterSelection()).resolves.toBe(true)
        expect(mocks.events).toEqual(['deactivate', 'select:-1'])
    })
})
