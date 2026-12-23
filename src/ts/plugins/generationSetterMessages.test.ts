import { describe, expect, it } from 'vitest'
import type { Message } from '../storage/database.svelte'
import { planGenerationSetterRanges, type GenerationSetterRange } from './generationSetterMessages'
import { getPluginMessageBaseline, PluginReadBaselines } from './pluginReadBaselines'

/** `a` is a row with the ID a, `=text` a row without one, `a=text` the row a with another text. */
const row = (text: string): Message => {
    const [id, data = id] = text.split('=')
    return { role: 'user', data, ...(id && { chatId: id }) }
}
const rows = (text: string) => text.split(' ').filter(Boolean).map(row)
const target = JSON.stringify(['character', 'chat'])

function apply(stored: Message[], ranges: GenerationSetterRange[]) {
    for (const range of ranges) {
        expect(stored.slice(range.start, range.start + range.before.length)).toEqual(range.before)
        stored.splice(range.start, range.before.length, ...range.messages)
    }
    return stored
}

/** The reverse of `rows`. IDs that are in none of the texts were made up by the store and are shown as `*`. */
function show(stored: Message[], ...texts: string[]) {
    const known = new Set(rows(texts.join(' ')).map(message => message.chatId))
    return stored.map(({ chatId, data }) => [!chatId ? '' : known.has(chatId) ? chatId : '*', data])
        .map(([id, data]) => id === data ? id : `${id}=${data}`).join(' ')
}

/** A plugin reads `read`, the store then holds `current`, and the plugin saves `submitted`. */
function plan(read: string, current: string, submitted: string, protectedRows: number[] = []) {
    const registry = new PluginReadBaselines('synthetic-plugin', () => 1)
    const chat = registry.track({ id: 'chat', message: rows(read) }, 'conversation', target, 1)
    chat.message = rows(submitted)
    const [intent] = registry.intent(chat, 'conversation', target, {})
    const list = intent.value as Message[]
    const { ranges } = planGenerationSetterRanges(getPluginMessageBaseline(list), list, rows(current), new Set(protectedRows))
    const stored = apply(rows(current), ranges)
    return show(stored, read, current, submitted)
}

describe('rows of a plugin write beside other writers', () => {
    it.each([
        ['a reorder around a row the plugin never saw', 'a b c', 'a x b c', 'c b a', [], 'c x b a'],
        ['a reorder across the streaming response', 'a b r c', 'a b r c', 'c b r a', [2], 'c b r a'],
        ['a row added inside the streaming response', 'a r s', 'a r s', 'a r x s', [1, 2], 'a r s x'],
        ['a row behind a removed one', 'a b c', 'a c', 'a b x c', [], 'a x c'],
        ['a row behind rows that are all removed', 'a', 'y', 'a x', [], 'y x'],
        ['an edited row that got an ID', 'a =b c', 'a s=b c', 'a =edited c', [], 'a s=edited c'],
        ['a removed row that got an ID', 'a =b c', 'a s=b c', 'a c', [], 'a c'],
        ['an ID that the plugin gives to a row', 'a =b', 'a =b', 'a own=b', [], 'a own=b'],
        ['equal rows without IDs', '=ok a =ok', 's=ok a t=ok', 'a =ok', [], 'a t=ok'],
        ['a row that the plugin has from elsewhere', 'a', 'a b', 'a b=edited c', [], 'a b=edited c'],
        ['a row whose ID is repeated', 'a', 'a', 'a x=one x=two', [], 'a *=one *=two'],
        ['an edited row that another writer removed', 'a b c', 'a c', 'a b=edited c=edited', [], 'a c=edited'],
    ] as [string, string, string, string, number[], string][])('stores %s', (_name, read, current, submitted, protectedRows, expected) => {
        expect(plan(read, current, submitted, protectedRows)).toBe(expected)
    })

    it.each([
        ['an edit of a last row', 'a =b', 'a s=other', 'a =edited'],
        ['a removal of a last row', 'a =b', 'a s=other', 'a'],
        ['an edit between known rows', 'a =b c', 'a s=other c', 'a =edited c'],
        ['a removal between known rows', 'a =b c', 'a s=other c', 'a c'],
    ])('rejects %s whose place cannot be proven', (_name, read, current, submitted) => {
        // The stored row is either the read row, rewritten, or a new one in its place.
        expect(() => plan(read, current, submitted)).toThrow('stale read baseline')
    })

    it.each([
        ['removes a row that only the last save had', 'a', 'a b c', 'a c', 'a c'],
        ['puts a removed row back with a change', 'a b', 'a', 'a b=edited', 'a b=edited'],
        ['keeps what an older copy does not know', 'a', 'a b', 'a c', 'a c b'],
        ['takes the place of an edited row from the last save', '=a', '=a b', 'b =x', 'b *=x'],
        ['gives a stored row to one submitted row', '=a b', 'b =a', '=x b =ay', '*=x b *=ay'],
    ])('%s when a plugin saves a copy', (_name, read, saved, submitted, expected) => {
        const registry = new PluginReadBaselines('synthetic-plugin', () => 1)
        registry.track({ id: 'chat', message: rows(read) }, 'conversation', target, 1)
        let stored = rows(read)
        for (const text of [saved, submitted]) {
            const copy = { id: 'chat', message: rows(text) }
            const intents = registry.intent(copy, 'conversation', target, {})
            const list = intents[0].value as Message[]
            const plan = planGenerationSetterRanges(getPluginMessageBaseline(list), list, stored, new Set())
            stored = apply(stored, plan.ranges)
            registry.acceptSaved(copy, 'conversation', target, intents, 1, plan.rows)
        }
        expect(show(stored, read, saved, submitted)).toBe(expected)
    })

    it.each([
        ['keeps the row of the other', 0, 'a *=one', '=one-b', 'a *=one-b *=one'],
        ['keeps an equal row of the other', 0, 'a *=one', '=one', 'a *=one *=one'],
        ['keeps what another writer made of the row of the other', 0, 'a *=other', '=one-b', 'a *=one-b *=other'],
        ['stores its own row after the row of the other was removed', 0, 'a', '=one-b', 'a *=one-b'],
        // The first object is saved again after so many others that its last save is forgotten.
        ['stores a row that grows once', 5, 'a *=one', '=one-b', 'a *=one-b'],
    ])('%s when an object adds a row after another save', (_name, later, between, text, expected) => {
        const registry = new PluginReadBaselines('synthetic-plugin', () => 1)
        const read = () => registry.track({ id: 'chat', message: rows('a') }, 'conversation', target, 1)
        const [first, second, ...others] = Array.from({ length: 2 + later }, read)
        let stored = rows('a')
        const save = (chat: typeof first, text: string) => {
            chat.message.push(row(text))
            const intents = registry.intent(chat, 'conversation', target, {})
            const list = intents[0].value as Message[]
            const plan = planGenerationSetterRanges(getPluginMessageBaseline(list), list, stored, new Set())
            stored = apply(stored, plan.ranges)
            registry.acceptSaved(chat, 'conversation', target, intents, 1, plan.rows)
        }
        save(first, '=one')
        const texts = rows(between).map(message => message.data)
        stored = stored.slice(0, texts.length).map((message, index) => ({ ...message, data: texts[index] }))
        for (const other of others) {
            Object.assign(other, { note: others.indexOf(other) })
            registry.acceptSaved(other, 'conversation', target, registry.intent(other, 'conversation', target, {}), 1)
        }
        if (later) first.message.pop()
        save(later ? first : second, text)
        expect(show(stored, 'a')).toBe(expected)
    })

    it.each([
        ['stores another text for a row that the first changed', 'g=a x', [[0, '=b x'], [1, '=c x']], 'g=c x'],
        ['removes a row that the first changed', 'g=a x', [[0, '=b x'], [1, 'x']], 'x'],
        ['keeps the row that the first put in the place of a removed one', 'g=a x', [[0, 'x'], [0, '=b x'], [1, 'x']], '*=b x'],
        ['stores another text for a row that the first gave an ID of its own', 'g=a x', [[0, 'own=a x'], [1, '=c x']], '*=c x'],
        ['removes a row that the first gave an ID of its own', 'g=a x', [[0, 'own=a x'], [1, 'x']], 'x'],
        ['keeps such a row when no row had an ID', '=a x', [[0, 'x'], [0, '=b x'], [1, 'x']], '*=b x'],
        // A save outside a reply stores the list as a whole and shows no IDs.
        ['rejects a change of a row that the first changed outside a reply', 'g=a x', [[0, '=b x', true], [1, '=c x']], undefined],
    ] as [string, string, [number, string, boolean?][], string | undefined][])('%s when two objects read a row without an ID', (_name, before, saves, expected) => {
        const registry = new PluginReadBaselines('synthetic-plugin', () => 1)
        const chats = [0, 1].map(() => registry.track({ id: 'chat', message: rows('=a x') }, 'conversation', target, 1))
        let stored = rows(before)
        const run = () => {
            for (const [chat, text, whole] of saves) {
                chats[chat].message = rows(text)
                const intents = registry.intent(chats[chat], 'conversation', target, {})
                const list = intents[0].value as Message[]
                const plan = planGenerationSetterRanges(getPluginMessageBaseline(list), list, stored, new Set())
                stored = apply(stored, plan.ranges)
                registry.acceptSaved(chats[chat], 'conversation', target, intents, 1, whole ? undefined : plan.rows)
            }
        }
        if (expected === undefined) expect(run).toThrow('stale read baseline')
        else {
            run()
            expect(show(stored, 'g x')).toBe(expected)
        }
    })

    it('finds a row of an earlier save by the ID it was stored with', () => {
        const registry = new PluginReadBaselines('synthetic-plugin', () => 1)
        const chat = registry.track({ id: 'chat', message: rows('a') }, 'conversation', target, 1)
        const save = (submitted: string, current: Message[]) => {
            chat.message = rows(submitted)
            const intents = registry.intent(chat, 'conversation', target, {})
            const list = intents[0].value as Message[]
            const plan = planGenerationSetterRanges(getPluginMessageBaseline(list), list, current, new Set())
            registry.acceptSaved(chat, 'conversation', target, intents, 1, plan.rows)
            return plan.ranges
        }
        const [{ messages: [added] }] = save('a =b', rows('a'))
        expect(added.chatId).toEqual(expect.any(String))
        // Another writer changes the row and adds one, and the plugin's object still has no ID for it.
        const changed = { ...added, data: 'changed' }
        expect(save('a =edited', [...rows('a'), changed, ...rows('x')])).toEqual([
            expect.objectContaining({ start: 1, before: [changed], messages: [{ ...added, data: 'edited' }] }),
        ])
    })

    it.each([
        ['does not take another row for it on an edit', '=a', 'x', '=d p=e', 'x p=e'],
        ['does not take another row for it on a removal', '=a', 'x', 'p=e', 'x p=e'],
        ['stores an edit after it came back with its ID', 'a', 'a', 'a=d p=c', 'a=d p=c'],
        ['stores a new row before it and does not bring it back', '=a', '', '=d =b p=c', '*=d p=c'],
    ])('%s when a row was gone at the last save', (_name, read, between, submitted, expected) => {
        const registry = new PluginReadBaselines('synthetic-plugin', () => 1)
        const chat = registry.track({ id: 'chat', message: rows(read) }, 'conversation', target, 1)
        const save = (text: string, current: Message[]) => {
            chat.message = rows(text)
            const intents = registry.intent(chat, 'conversation', target, {})
            const list = intents[0].value as Message[]
            const plan = planGenerationSetterRanges(getPluginMessageBaseline(list), list, current, new Set())
            registry.acceptSaved(chat, 'conversation', target, intents, 1, plan.rows)
            return apply(current, plan.ranges)
        }
        const stored = save(read === 'a' ? 'a p=c' : '=b p=c', [])
        expect(show(stored, 'p')).toBe('p=c')
        expect(show(save(submitted, [...rows(between), ...stored]), 'a p x')).toBe(expected)
    })

    it('ignores a row whose place cannot be proven when the plugin did not change it', () => {
        expect(plan('a =b', 'a s=other', 'a=edited =b')).toBe('a=edited s=other')
    })
})
