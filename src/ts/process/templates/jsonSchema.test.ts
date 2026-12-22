import { expect, it, vi } from 'vitest'

vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())
vi.mock('src/ts/storage/database.svelte', () => ({ getDatabase: vi.fn() }))
vi.mock('src/ts/util', () => ({ jsonOutputTrimmer: (text: string) => text.trim() }))

import { extractJSON } from './jsonSchema'

it.each([
    ['text', 'top'],
    ['response.text.0', 'hello'],
    ['response.score', '3'],
    ['response.missing.0', ''],
    ['response.text.4', ''],
])('extracts %s from a JSON reply', (path, expected) => {
    const reply = JSON.stringify({ text: 'top', response: { text: ['hello'], score: 3 } })

    expect(extractJSON(`${reply}\n`, path)).toBe(expected)
})
