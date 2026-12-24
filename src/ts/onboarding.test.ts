import { describe, expect, it } from 'vitest'
import { normalizeOnboarding, parseMultipleValue, toggleMultipleValue } from './onboarding'

describe('normalizeOnboarding', () => {
    const imported = { enabled: true, mode: 'html', title: 'Intro', html: '<div>Hi</div>', floatingButton: true }

    it('keeps the custom layout and the floating button HTML of a card', () => {
        expect(normalizeOnboarding({ ...imported, fullCustomHTML: true, floatingButtonHTML: '<b>Open</b>' }))
            .toMatchObject({ ...imported, fullCustomHTML: true, floatingButtonHTML: '<b>Open</b>' })
    })

    it('reads a card that leaves them unset the same as a card without them', () => {
        const without = normalizeOnboarding(imported)
        expect(without).toEqual({ ...imported, description: '', questions: [] })
        expect(normalizeOnboarding({ ...imported, fullCustomHTML: false, floatingButtonHTML: '' })).toEqual(without)
        expect(normalizeOnboarding({ ...imported, fullCustomHTML: 'yes', floatingButtonHTML: 3 })).toEqual(without)
    })
})

describe('toggleMultipleValue', () => {
    it('adds a value that is not chosen and removes one that is', () => {
        const one = toggleMultipleValue(undefined, 'a')
        const two = toggleMultipleValue(one, 'b')
        expect([one, two, toggleMultipleValue(two, 'a')].map(parseMultipleValue)).toEqual([['a'], ['a', 'b'], ['b']])
    })
})
