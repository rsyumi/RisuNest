import { describe, expect, it } from 'vitest'
import type { PromptItemPlain } from './prompt'
import { mergeReasoningPrefill, promptReasoningPrefill } from './reasoningPrefill'

const block = (patch: Partial<PromptItemPlain>): PromptItemPlain => ({
    type: 'plain',
    type2: 'normal',
    text: 'visible',
    role: 'bot',
    ...patch,
})

describe('promptReasoningPrefill', () => {
    it('parses the prefill of a character block', () => {
        const parse = (text: string) => text.replace('{{char}}', 'Mira')
        expect(promptReasoningPrefill(block({ reasoningPrefill: '{{char}} thinks first' }), parse)).toBe('Mira thinks first')
    })

    it('sends nothing for a block that is not a character block, even with a stored prefill', () => {
        for (const role of ['user', 'system'] as const) {
            expect(promptReasoningPrefill(block({ role, reasoningPrefill: 'kept' }), text => text)).toBeUndefined()
        }
    })

    it('treats a missing, empty, or whitespace-only prefill as none', () => {
        for (const reasoningPrefill of [undefined, '', '  \n'] as const) {
            expect(promptReasoningPrefill(block({ reasoningPrefill }), text => text)).toBeUndefined()
        }
    })

    it('sends nothing when the macros parse to blank text', () => {
        expect(promptReasoningPrefill(block({ reasoningPrefill: '{{empty}}' }), () => ' ')).toBeUndefined()
    })
})

describe('mergeReasoningPrefill', () => {
    it('joins two prefills in order and keeps a lone one', () => {
        expect(mergeReasoningPrefill('first', 'second')).toBe('first\nsecond')
        expect(mergeReasoningPrefill('first', undefined)).toBe('first')
        expect(mergeReasoningPrefill(undefined, 'second')).toBe('second')
        expect(mergeReasoningPrefill(undefined, undefined)).toBeUndefined()
    })
})
